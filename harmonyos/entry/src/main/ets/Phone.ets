import { DocumentSave } from './DocumentSave';
import { common, wantAgent } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BusinessError, deviceInfo, power } from '@kit.BasicServicesKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { picker } from '@kit.CoreFileKit';
import { detectBarcode, scanBarcode, scanCore } from '@kit.ScanKit';
import { notificationManager } from '@kit.NotificationKit';
import { HOME, isHome } from './Routes';

const ALERT_ID = 101;
// NotificationFlagStatus.TYPE_CLOSE is not re-exported by the public API 24 kit.
const NOTIFICATION_FLAG_CLOSED = 2;

export class Phone {
  static background: boolean = false;
  private port?: webview.WebMessagePort;
  private scanning: boolean = false;
  private selecting: boolean = false;
  private pendingAlert: boolean = false;

  private save: DocumentSave = new DocumentSave();
  private actionsReady: boolean = false;
  private backRequested: number = 0;

  back(): boolean {
    if (!this.actionsReady || !this.port) return false;
    const now = Date.now();
    if (now - this.backRequested < 800) return true;
    try {
      this.backRequested = now;
      this.port.postMessageEvent('back');
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    this.actionsReady = false;
    this.backRequested = 0;
    this.save.close();
    const port = this.port;
    this.port = undefined;
    try {
      port?.close();
    } catch {
      // Navigation may have already closed the outgoing port.
    }
  }

  connect(controller: webview.WebviewController, ctx: common.UIAbilityContext): void {
    try {
      this.close();
      if (!isHome(controller.getUrl())) return;
      const ports = controller.createWebMessagePorts();
      this.save = new DocumentSave();
      this.port = ports[0];
      ports[0].onMessageEvent((msg) => {
        if (ports[0] !== this.port) return;
        this.handle(msg, ctx, ports[0], controller)
          .catch(() => console.warn('Clowder: channel closed'));
      });
      controller.postMessage('clowder:harmony', [ports[1]], HOME);
    } catch {
      this.close();
      console.warn('Clowder: cannot attach mobile features');
    }
  }

  private async handle(msg: webview.WebMessage, ctx: common.UIAbilityContext,
    port: webview.WebMessagePort, controller: webview.WebviewController): Promise<void> {
    try {
      if (!isHome(controller.getUrl())) return;
      if (msg === 'actions-v1') {
        // Keep system back enabled until the current document answers our offer.
        this.actionsReady = true;
        return;
      }
      if (msg === 'handled' || msg === 'root') {
        const pending = this.backRequested;
        this.backRequested = 0;
        if (msg === 'root' && !Phone.background && pending && Date.now() - pending < 800) {
          await ctx.moveAbilityToBackground();
        }
        return;
      }
      if (typeof msg !== 'string' || msg.startsWith('save:') || msg === 'abort-save') {
        await this.save.handle(msg, ctx, port, Phone.background);
        return;
      }
      if (msg.startsWith('open:') && !Phone.background) {
        const url = msg.substring(5);
        try {
          if (url.length > 4096) throw new Error('blocked');
          // Only ASCII and C1 controls affect these checks. Preserve legacy query bytes
          // and literal percent signs in web URLs; keep mail and phone decoding strict.
          const decoded = /^https?:\/\//i.test(url)
            ? url.replace(/%(?:[0-7][0-9a-f]|c2%[89][0-9a-f])/gi, (s: string) => decodeURIComponent(s))
            : decodeURIComponent(url);
          if (/[\x00-\x1f\x7f-\x9f\\]|pairSecret|[?#&]pair=/i.test(decoded)) throw new Error('blocked');
          const isPhone = /^tel:\+?\d{1,24}$/.test(url);
          const isMail = url.startsWith('mailto:') && /^mailto:[^\s/?#@:,]+@[^\s/?#@:,]+(?:\?[^#]*)?$/.test(decoded);
          if (isPhone || isMail) {
            // Display the number or draft in its handler. Never place a call or send mail.
            await ctx.startAbility({ action: 'ohos.want.action.viewData', uri: url });
          } else {
            const authority = url.replace(/^https?:\/\//i, '').split(/[/?#]/)[0];
            if (!/^https?:\/\//i.test(url) || !authority || / /.test(url) || /[@%]/.test(authority) ||
              /^clowder\.localhost\.?(:|$)/i.test(authority)) throw new Error('blocked');
            await ctx.openLink(url);
          }
        } catch (err) {
          // viewData already opens the system "no available app" sheet.
          const noHandler = (err as BusinessError).code === 16000019 &&
            (url.startsWith('mailto:') || url.startsWith('tel:'));
          if (!noHandler && this.port === port) port.postMessageEvent('open-error');
        }
        return;
      }
      if ((msg === 'scan' || msg === 'album') && !this.scanning && !Phone.background) {
        this.scanning = true;
        let reply = 'cancel';
        try {
          if (msg === 'album') {
            const selected = await new photoAccessHelper.PhotoViewPicker().select({
              MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE, maxSelectNumber: 1
            });
            if (selected.photoUris.length > 0) {
              const codes = await detectBarcode.decode({ uri: selected.photoUris[0] },
                { scanTypes: [scanCore.ScanType.QR_CODE] });
              reply = codes.length === 1 ? 'qr:' + codes[0].originalValue : 'scan-error';
            }
          } else {
            const code = await scanBarcode.startScanForResult(ctx, {
              scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true, enableMultiMode: false
            });
            reply = 'qr:' + code.originalValue;
          }
        } catch (err) {
          if ((err as BusinessError).code !== 1000500002) reply = 'scan-error';
        } finally {
          this.scanning = false;
        }
        if (this.port === port) port.postMessageEvent(reply);
      } else if (msg === 'enable' || msg === 'status') {
        if (!this.actionsReady) port.postMessageEvent('actions-v1');
        if (msg === 'enable' && !Phone.background) {
          try {
            await notificationManager.requestEnableNotification(ctx);
          } catch {
            // The system may already have recorded the user's decision.
          }
        }
        const enabled = await notificationManager.isNotificationEnabled();
        if (this.port === port) port.postMessageEvent(enabled ? 'enabled' : 'disabled');
      } else if (typeof msg === 'string' && msg.startsWith('alert:') && Phone.background && !this.pendingAlert) {
        this.pendingAlert = true;
        try {
          if (!(await notificationManager.isNotificationEnabled())) return;
          const target = await wantAgent.getWantAgent({
            wants: [{ bundleName: ctx.abilityInfo.bundleName, abilityName: ctx.abilityInfo.name }],
            operationType: wantAgent.OperationType.START_ABILITY, requestCode: ALERT_ID,
            wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
          });
          if (!Phone.background || this.port !== port) return;
          const preview = deviceInfo.sdkApiVersion >= 23 && power.isActive() ? msg.substring(6, 134) : '';
          const request: notificationManager.NotificationRequest = {
            id: ALERT_ID, wantAgent: target, distributedOption: { isDistributed: false },
            content: {
              notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
              normal: { title: '猫咖', text: preview || '有新消息或待处理事项，点击查看' }
            }
          };
          // API 23+ NotificationFlagStatus.TYPE_CLOSE. Keep the preview off the lock screen
          // even if the device locks after delivery or global previews are enabled.
          if (preview) request.notificationFlags = { lockScreenEnabled: NOTIFICATION_FLAG_CLOSED };
          await notificationManager.publish(request);
        } finally {
          this.pendingAlert = false;
        }
      }
    } catch {
      if (msg === 'status' || msg === 'enable') {
        try {
          port.postMessageEvent('disabled');
        } catch {
          if (this.port === port) this.close();
        }
      } else {
        console.warn('Clowder: phone action unavailable');
      }
    }
  }

  async choose(event: OnShowFileSelectorEvent, ctx: common.UIAbilityContext): Promise<void> {
    if (this.selecting) {
      event.result.handleFileList([]);
      return;
    }
    this.selecting = true;
    let files: string[] = [];
    try {
      const max = event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode ? 9 : 1;
      const types = [...event.fileSelector.getAcceptType()];
      if (typeof event.fileSelector.getMimeTypes === 'function') types.push(...event.fileSelector.getMimeTypes());
      if (types.some((s: string) => /^(image\/|\.?jpe?g$|\.?png$)/i.test(s))) {
        const photos = new photoAccessHelper.PhotoViewPicker();
        const selected = await photos.select({
          MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE, maxSelectNumber: max
        });
        files = selected.photoUris;
      } else {
        files = await new picker.DocumentViewPicker(ctx).select({ maxSelectNumber: max });
      }
    } catch {
      files = [];
    } finally {
      this.selecting = false;
      event.result.handleFileList(files);
    }
  }
}

export function foreground(): void {
  Phone.background = false;
  notificationManager.cancel(ALERT_ID).catch(() => {});
}
