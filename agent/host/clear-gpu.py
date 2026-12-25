"""Overwrites all free GPU memory, reads it back, and prints what was cleared. Needs only the NVIDIA driver."""
import ctypes
import json
import sys

PATTERN = 0xA5C3F00D
MIB = 1 << 20


def clear(cuda):
    def call(name, *args):
        status = getattr(cuda, name)(*args)
        if status != 0:
            sys.exit(f"{name} failed with CUDA error {status}")

    count, device, context = ctypes.c_int(), ctypes.c_int(), ctypes.c_void_p()
    total, name = ctypes.c_size_t(), ctypes.create_string_buffer(100)
    call("cuInit", 0)
    call("cuDeviceGetCount", ctypes.byref(count))
    if count.value != 1:
        sys.exit(f"expected 1 GPU, found {count.value}")
    call("cuDeviceGet", ctypes.byref(device), 0)
    call("cuDeviceGetName", name, 100, device)
    call("cuDeviceTotalMem_v2", ctypes.byref(total), device)
    call("cuCtxCreate_v2", ctypes.byref(context), 0, device)

    # Hold everything at once, in ever smaller blocks, so that no part can be missed or counted twice.
    blocks, size = [], 1024 * MIB
    while size >= MIB:
        pointer = ctypes.c_uint64()
        if cuda.cuMemAlloc_v2(ctypes.byref(pointer), ctypes.c_size_t(size)) == 0:
            blocks.append((pointer, size))
        else:
            size //= 2

    for value in (PATTERN, 0):
        for pointer, size in blocks:
            call("cuMemsetD32_v2", pointer, ctypes.c_uint(value), ctypes.c_size_t(size // 4))
        call("cuCtxSynchronize")
        expected = value.to_bytes(4, "little") * (MIB // 4)
        found = ctypes.create_string_buffer(MIB)
        for pointer, size in blocks:
            for offset in range(0, size, 64 * MIB):  # a sample of every 64 MiB
                call("cuMemcpyDtoH_v2", found, ctypes.c_uint64(pointer.value + offset), ctypes.c_size_t(MIB))
                if found.raw != expected:
                    sys.exit("GPU memory did not keep what was written")
    return {"name": name.value.decode(), "total": total.value, "cleared": sum(size for _, size in blocks)}


if __name__ == "__main__":
    print(json.dumps(clear(ctypes.CDLL("libcuda.so.1"))))
