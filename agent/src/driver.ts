export interface Vm {
  user: string;
  /** The VM's public SSH host key, so the buyer can check who they are talking to. */
  hostKey: string;
  gpu: string;
}
export interface Meter { cpuSeconds: number; networkBytes: number }

/** Runs VMs for one GPU. `id` is an offer id. Every method can be repeated safely. */
export interface Driver {
  readonly simulated: boolean;
  /** Reasons why this machine cannot take a rental now. Empty when it is healthy. */
  checkHost(): Promise<string[]>;
  /** Boots a new VM and proves the GPU works inside it. Replaces any earlier VM with this id. */
  create(id: string, endTime: number): Promise<Vm>;
  setBuyerKey(id: string, publicKey: string): Promise<void>;
  /** Where the VM's SSH server listens, as seen from this machine. */
  target(id: string): { host: string; port: number };
  /**
   * Whether the operator's side still works. It must not depend on anything the buyer controls inside the VM: otherwise
   * a buyer could fake a failure to get a refund. Restarts the VM when the buyer switched it off.
   */
  check(id: string): Promise<{ ok: boolean; note?: string }>;
  meter(id: string): Promise<Meter>;
  /** Switches the VM off at once. */
  powerOff(id: string): Promise<void>;
  /** Removes the VM, its disk and what is left in GPU memory. Throws unless all of it is confirmed gone. */
  wipe(id: string): Promise<void>;
}
