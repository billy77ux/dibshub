#!/usr/bin/env bash
# Prepares a dedicated Ubuntu 24.04 machine for real rentals. Run it as root, from the agent folder:
#   sudo ./host/setup.sh 0000:01:00.0
# It reserves that GPU for VMs, so this machine can no longer use it for its own display.
set -euo pipefail

pci="${1:-}"
driver="${NVIDIA_DRIVER:-580-server}"
image_url="https://cloud-images.ubuntu.com/noble/current"
here="$(cd "$(dirname "$0")" && pwd)"
fail() { echo "ERROR: $*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail "run this with sudo"
. /etc/os-release
[ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ] || fail "this script supports Ubuntu 24.04"
[[ "$pci" =~ ^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.0$ ]] || fail "give the GPU's address, for example 0000:01:00.0. Find it with: lspci -Dnn | grep -i nvidia"
device="/sys/bus/pci/devices/$pci"
[ "$(cat "$device/vendor" 2>/dev/null)" = 0x10de ] || fail "$pci is not an NVIDIA GPU"
[ "$(cat "$device/boot_vga" 2>/dev/null || echo 0)" = 0 ] || fail "$pci is this machine's display. Select the integrated graphics in the BIOS first"
[ -e /dev/kvm ] || fail "KVM is missing. Enable virtualization (VT-x or AMD-V) in the BIOS"

echo "== Installing packages"
apt-get update -q
DEBIAN_FRONTEND=noninteractive apt-get install -yq qemu-system-x86 qemu-utils ovmf libvirt-daemon-system libvirt-clients \
  cloud-image-utils libguestfs-tools nftables openssh-client curl

echo "== Reserving the GPU for VMs"
ids=""
for f in "${device%.0}".*; do
  ids="${ids:+$ids,}$(sed s/^0x// "$f/vendor"):$(sed s/^0x// "$f/device")"
done
cat > /etc/modprobe.d/dibshub-vfio.conf <<CONF
options vfio-pci ids=$ids disable_vga=1
softdep nvidia pre: vfio-pci
softdep nouveau pre: vfio-pci
softdep snd_hda_intel pre: vfio-pci
softdep xhci_pci pre: vfio-pci
blacklist nouveau
CONF
echo vfio-pci > /etc/modules-load.d/dibshub-vfio.conf
mkdir -p /etc/default/grub.d
echo 'GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT intel_iommu=on iommu=pt"' > /etc/default/grub.d/dibshub.cfg
update-grub
update-initramfs -u

echo "== Creating the isolated VM network"
install -d -m 755 /etc/dibshub
install -m 644 "$here/firewall.nft" /etc/dibshub/firewall.nft
cat > /etc/systemd/system/dibshub-firewall.service <<'UNIT'
[Unit]
Description=DibsHub VM firewall
Before=libvirtd.service network-pre.target
Wants=network-pre.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/dibshub/firewall.nft
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable dibshub-firewall
systemctl restart dibshub-firewall
if ! virsh net-info dibshub >/dev/null 2>&1; then
  net="$(mktemp)"
  # No DHCP and no DNS, so the VM has no service on this machine to talk to.
  cat > "$net" <<'XML'
<network>
  <name>dibshub</name>
  <forward mode='nat'/>
  <bridge name='virbr-dibs' stp='on' delay='0'/>
  <dns enable='no'/>
  <ip address='10.213.0.1' netmask='255.255.255.0'/>
</network>
XML
  virsh net-define "$net"
  rm "$net"
fi
virsh net-autostart dibshub
virsh net-info dibshub | grep -q 'Active: *yes' || virsh net-start dibshub

echo "== Building the VM image (this takes several minutes)"
data=/var/lib/dibshub
install -d -m 711 "$data" "$data/disks"
work="$(mktemp -d "$data/build.XXXXXX")"
trap 'rm -rf "$work"' EXIT
name=noble-server-cloudimg-amd64.img
curl -fL --proto '=https' -o "$work/$name" "$image_url/$name"
curl -fsSL --proto '=https' -o "$work/SHA256SUMS" "$image_url/SHA256SUMS"
(cd "$work" && grep " \*$name\$" SHA256SUMS | sha256sum -c -) || fail "the downloaded image is damaged"
qemu-img convert -O qcow2 "$work/$name" "$work/base.qcow2"
qemu-img resize -q "$work/base.qcow2" 20G
virt-customize --quiet -a "$work/base.qcow2" \
  --run-command "growpart /dev/sda 1 && resize2fs /dev/sda1" \
  --run-command 'apt-get update -q' \
  --install "linux-image-generic,linux-modules-nvidia-$driver-open-generic,nvidia-headless-no-dkms-$driver-open,nvidia-utils-$driver,nvidia-modprobe,python3" \
  --run-command 'update-grub' \
  --run-command 'cloud-init clean --logs --seed' \
  --truncate /etc/machine-id
chmod 644 "$work/base.qcow2"
mv "$work/base.qcow2" "$data/base.qcow2"

echo
echo "Done. Turn swap off, reboot, and then run the agent's health check."
