// An operation can fail for artwork or geometry limits without a programming error.
export class PaintOperationError extends Error {
  constructor(code, detail = code) {
    super(detail);
    this.code = code;
  }
}
