import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';
import { acceptsJson, Identity, MAX_BODY, MAX_FILE, ORIGIN, PairFile, parseFile, Route } from './Protocol';
import { Channel, Response } from './Session';
import { encodeTurn, Turn } from './Fleet';

function decode(bytes: Uint8Array): string {
  return util.TextDecoder.create('utf-8', { fatal: true }).decodeToString(bytes);
}

// Both sources are reached only through explicit button actions. No URI or
// path is received via the Ability's Want, retained, or passed to the gateway.
export async function choosePair(context: common.UIAbilityContext, sandbox: boolean): Promise<PairFile | undefined> {
  let path = '';
  if (sandbox) {
    path = context.filesDir + '/pc-pair.json';
  } else {
    const options = new picker.DocumentSelectOptions();
    options.maxSelectNumber = 1;
    options.fileSuffixFilters = ['配对文件|.json'];
    const paths = await new picker.DocumentViewPicker(context).select(options);
    if (!paths.length) {
      return undefined;
    }
    if (paths.length !== 1 || !paths[0].startsWith('file://')) {
      throw new Error('selection');
    }
    path = paths[0];
  }
  try {
    const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY | fileIo.OpenMode.NOFOLLOW | fileIo.OpenMode.NONBLOCK);
    try {
      const info = await fileIo.stat(file.fd);
      if (!info.isFile() || info.size <= 0 || info.size > MAX_FILE) {
        throw new Error('size');
      }
      const bytes = new ArrayBuffer(MAX_FILE + 1);
      try {
        const count = await fileIo.read(file.fd, bytes);
        if (count !== info.size || count > MAX_FILE || (await fileIo.stat(file.fd)).size !== count) {
          throw new Error('size');
        }
        return parseFile(decode(new Uint8Array(bytes, 0, count)));
      } finally {
        new Uint8Array(bytes).fill(0);
      }
    } finally {
      await fileIo.close(file);
    }
  } catch {
    throw new Error('file');
  }
}

function validateResponse(reply: http.HttpResponse): Response {
  const extra = reply.connectionExtraInfo;
  if ((reply.responseCode >= 300 && reply.responseCode < 400) || (extra && extra.redirectCount > 0)) {
    return { status: 'redirect', body: '' };
  }
  if (extra && (extra.isProxyConnection || extra.isCacheHit ||
    (extra.remoteAddress && extra.remoteAddress !== '127.0.0.1') ||
    (extra.remotePort > 0 && extra.remotePort !== 31443))) {
    return { status: 'indirect', body: '' };
  }
  if (reply.responseCode === 401) {
    return { status: 'expired', body: '' };
  }
  if (reply.responseCode === 409) {
    return { status: 'conflict', body: '' };
  }
  if (reply.responseCode !== 200 || reply.cookies || !acceptsJson(reply.header) ||
    !(reply.result instanceof ArrayBuffer) || reply.result.byteLength > MAX_BODY) {
    return { status: 'invalid', body: '' };
  }
  try {
    return { status: 'ok', body: decode(new Uint8Array(reply.result)) };
  } catch {
    return { status: 'invalid', body: '' };
  }
}

export class LocalChannel implements Channel {
  private active?: http.HttpRequest;

  cancel(): void {
    const task = this.active;
    this.active = undefined;
    if (task) {
      try {
        task.destroy();
      } catch {
        // The task may have completed as the page was hidden.
      }
    }
  }

  async send(route: Route, identity: Identity, bearer: string, turn?: Turn, version: number = 2): Promise<Response> {
    if (this.active || !['/pair', '/desk', '/write', '/read', '/review', '/turn', '/revoke'].includes(route) ||
      (route === '/turn') !== (turn !== undefined)) {
      return { status: 'invalid', body: '' };
    }
    let body = '';
    if (turn !== undefined) {
      try {
        body = encodeTurn(turn, bearer, identity.pin, version);
      } catch {
        return { status: 'invalid', body: '' };
      }
    }
    const task = http.createHttp();
    this.active = task;
    try {
      const headers: Record<string, string> = {
        'Authorization': 'Bearer ' + bearer,
        'Accept': 'application/json',
        'Connection': 'close'
      };
      const options: http.HttpRequestOptions = {
        method: route === '/desk' ? http.RequestMethod.GET : http.RequestMethod.POST,
        header: headers,
        caData: identity.ca,
        certificatePinning: { publicKeyHash: identity.pin, hashAlgorithm: 'SHA-256' },
        remoteValidation: 'system',
        tlsOptions: {
          tlsVersionMin: http.TlsVersion.TLS_V_1_2,
          tlsVersionMax: http.TlsVersion.TLS_V_1_3
        },
        usingProtocol: http.HttpProtocol.HTTP1_1,
        usingCache: false,
        usingProxy: false,
        maxRedirects: 0,
        connectTimeout: 2500,
        readTimeout: 4500,
        maxLimit: MAX_BODY,
        expectDataType: http.HttpDataType.ARRAY_BUFFER
      };
      if (body) {
        headers['Content-Type'] = 'application/json';
        options.extraData = body;
      }
      const reply = await task.request(ORIGIN + route, options);
      return validateResponse(reply);
    } catch (error) {
      const code = (error as BusinessError).code;
      if (code === 2300047) {
        return { status: 'redirect', body: '' };
      }
      if ([2300035, 2300058, 2300059, 2300060, 2300077, 2300090].includes(code)) {
        return { status: 'trust', body: '' };
      }
      if (code === 2300028) {
        return { status: 'timeout', body: '' };
      }
      return { status: 'offline', body: '' };
    } finally {
      if (this.active === task) {
        this.cancel();
      }
    }
  }
}
