export type MachineErrorCode =
  | 'SSH_CONNECT' | 'SSH_TIMEOUT' | 'SSH_BINARY'
  | 'WORKSPACE_INVALID' | 'WORKSPACE_NOT_WRITABLE'
  | 'MACHINE_NOT_FOUND' | 'MACHINE_DUPLICATE' | 'MACHINE_IN_USE' | 'INPUT_INVALID';

export class MachineError extends Error {
  constructor(readonly code: MachineErrorCode, message: string) { super(message); this.name = 'MachineError'; }
  get status(): number {
    switch (this.code) {
      case 'MACHINE_NOT_FOUND': return 404;
      case 'MACHINE_DUPLICATE': return 409;
      case 'MACHINE_IN_USE': return 409;
      case 'INPUT_INVALID':
      case 'WORKSPACE_INVALID': return 400;
      default: return 400;
    }
  }
}