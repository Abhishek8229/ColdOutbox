/** A file ColdOutbox will not import, with a plain reason and a stable code. */
export class FileRejected extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'FileRejected';
    this.code = code;
  }
}
