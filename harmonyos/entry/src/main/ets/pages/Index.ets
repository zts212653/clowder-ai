import { webview } from '@kit.ArkWeb';
import { HOME, isHome, assetPath, mimeType, APP_POLICY, WORK_POLICY } from '../Routes';

import { common } from '@kit.AbilityKit';
import { Phone } from '../Phone';

function response(body: string | Resource, mime: string, status: number, policy: string = APP_POLICY): WebResourceResponse {
  const result = new WebResourceResponse();
  result.setResponseCode(status);
  result.setReasonMessage(status === 200 ? 'OK' : 'Not Found');
  result.setResponseMimeType(mime);
  if (mime.startsWith('text/') || mime.startsWith('application/') || mime === 'image/svg+xml') {
    result.setResponseEncoding('utf-8');
  }
  result.setResponseHeader([
    { headerKey: 'Cache-Control', headerValue: 'no-store' },
    { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' },
    { headerKey: 'Content-Security-Policy', headerValue: policy }
  ]);
  result.setResponseData(body);
  return result;
}

function intercept(request: WebResourceRequest): WebResourceResponse {
  const url = request.getRequestUrl();
  // Keep remote subresources out of the app document, including external message images.
  const path = assetPath(url);
  if (request.getRequestMethod() !== 'GET' || !path || (request.isMainFrame() && !isHome(url))) {
    return response('', 'text/plain', 404);
  }
  if (path === 'work-frame.html') return response($rawfile('work-frame.html'), 'text/html', 200, WORK_POLICY);
  // Same discovery endpoint used by resolveRelayOrigin in the web client.
  if (path === 'api/v1/health') return response('{"mode":"relay"}', 'application/json', 200);
  const mime = mimeType(path);
  if (!mime) return response('', 'text/plain', 404);
  return response($rawfile('web/' + path), mime, 200);
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();

  private phone: Phone = new Phone();

  onBackPress(): boolean {
    return this.phone.back();
  }

  aboutToDisappear(): void {
    this.phone.close();
  }

  build() {
    Column() {
      Web({ src: HOME, controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        // The chat layout owns the viewport, including the header and composer.
        .zoomAccess(false)
        .fileAccess(false)
        .onPageEnd(() => {
          this.phone.connect(this.controller, this.getUIContext().getHostContext() as common.UIAbilityContext);
        })
        .onShowFileSelector((event: OnShowFileSelectorEvent) => {
          if (!isHome(this.controller.getUrl())) return false;
          this.phone.choose(event, this.getUIContext().getHostContext() as common.UIAbilityContext)
            .catch(() => console.warn('Clowder: file selection failed'));
          return true;
        })
        .onLoadIntercept((event: OnLoadInterceptEvent) => {
          return event.data.isMainFrame() && !isHome(event.data.getRequestUrl());
        })
        .onInterceptRequest((event: OnInterceptRequestEvent) => intercept(event.request))
    }
  }
}
