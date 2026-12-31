import { common } from '@kit.AbilityKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { webview } from '@kit.ArkWeb';

// The trusted top-level page supplies bytes, never a destination or a URL.
export class DocumentSave {
  private data?: Uint8Array;
  private pos: number = 0;
  private name: string = '';
  private choosing: boolean = false;
  private closed: boolean = false;

  close(): void {
    this.closed = true;
    this.data = undefined;
  }

  private reply(port: webview.WebMessagePort, result: string): void {
    if (this.closed) return;
    try {
      port.postMessageEvent(result);
    } catch {
      this.close();
    }
  }

  async handle(msg: webview.WebMessage, ctx: common.UIAbilityContext, port: webview.WebMessagePort,
    background: boolean): Promise<void> {
    if (this.closed) return;
    if (msg === 'abort-save') {
      this.data = undefined;
      return;
    }
    if (this.choosing) {
      if (typeof msg === 'string') this.reply(port, 'busy');
      return;
    }
    try {
      // Recheck on every chunk, including the last one that opens the system picker.
      if (background) throw new Error('background');
      if (typeof msg === 'string') {
        if (this.data) {
          this.reply(port, 'busy');
          return;
        }
        const parts = msg.split(':');
        const count = Number(parts[1]);
        if (parts.length !== 3 || !Number.isInteger(count) || count < 0 || count > 32 * 1024 * 1024) {
          throw new Error('size');
        }
        const name = parts[2];
        this.name = name && !/[/\\\x00-\x1F:*?"<>|]/.test(name) && name !== '.' && name !== '..' ? name : 'download';
        this.data = new Uint8Array(count);
        this.pos = 0;
      } else {
        if (!this.data) return;
        if (!msg.byteLength || msg.byteLength > 131072 || this.pos + msg.byteLength > this.data.length) {
          throw new Error('chunk');
        }
        this.data.set(new Uint8Array(msg), this.pos);
        this.pos += msg.byteLength;
      }
      if (this.pos < this.data.length) {
        this.reply(port, 'pull');
        return;
      }
      this.choosing = true;
      let outcome = 'cancel-save';
      try {
        const paths = await new picker.DocumentViewPicker(ctx).save({ newFileNames: [this.name] });
        if (!this.data || this.closed) return;
        if (paths.length > 0) {
          const bytes = this.data;
          const file = await fs.open(paths[0], fs.OpenMode.WRITE_ONLY | fs.OpenMode.TRUNC);
          try {
            let written = 0;
            while (written < bytes.length) {
              const n = await fs.write(file.fd, written ? bytes.slice(written).buffer : bytes.buffer);
              if (!n) throw new Error('write');
              written += n;
            }
          } finally {
            await fs.close(file);
          }
          outcome = 'saved';
        }
      } finally {
        this.choosing = false;
      }
      this.data = undefined;
      this.reply(port, outcome);
    } catch {
      this.data = undefined;
      this.reply(port, 'save-error');
    }
  }
}
