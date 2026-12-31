import {
  allowsAction, check, checkHistory, checkRevoked, Desk, Identity, isAction, PairFile, parseDesk,
  parseSession, Phase, Route, SESSION_MS, verifyProgress, working
} from './Protocol';
import { canTurn, encodeTurn, Fleet, memberIndex, Operation, parseFleet, topicCount, Turn, verifyFleet } from './Fleet';

export type Status = 'ok' | 'trust' | 'redirect' | 'indirect' | 'timeout' | 'offline' | 'invalid' | 'expired' | 'conflict';
export interface Response {
  status: Status;
  body: string;
}
export interface Channel {
  send(route: Route, identity: Identity, bearer: string, turn?: Turn, version?: number): Promise<Response>;
  cancel(): void;
}

type Mode = 'gate' | 'confirm' | 'desk' | 'locked' | 'unconfirmed';

// The only data handed to ArkUI. No CA, pin, credential, raw response or URI.
export class Screen {
  mode: Mode = 'gate';
  busy: string = '';
  hint: string = '';
  warning: boolean = false;
  view: Desk = { v: 1, project: '', topic: '', phase: 'ready', messages: [], source: '', proof: '' };
  fleet: Fleet = { v: 2, phase: 'idle', seq: 0, members: [], messages: [] };
  updated: string = '';
}

function failureText(status: Status): string {
  if (status === 'redirect') {
    return '服务要求重定向，已阻止跳转。请核对本机离线启动器。';
  }
  if (status === 'indirect') {
    return '连接并非本机直连，或响应来自缓存。已阻止访问。';
  }
  if (status === 'trust') {
    return '本机服务未通过安全验证。请检查配对文件是否来自本次启动。';
  }
  if (status === 'timeout') {
    return '本机服务响应超时。';
  }
  if (status === 'offline') {
    return '未能建立安全连接。请确认本机离线启动器仍在运行。';
  }
  return '服务返回的内容不符合配对协议，已阻止显示。';
}

function clockText(): string {
  const now = new Date();
  return [now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((n: number): string => n.toString().padStart(2, '0')).join(':');
}

export class Session {
  private channel: Channel;
  private emit: (value: Screen) => void;
  private now: () => number;
  private screen: Screen = new Screen();
  private pending?: PairFile;
  private identity?: Identity;
  private bearer: string = '';
  // Memory-only echo guard. Never pass the spent ticket to the channel again.
  private spentTicket: string = '';
  private phase: Phase = 'ready';
  private legacy?: Desk;
  private fleet?: Fleet;
  private submitted?: Turn;
  private foreground: boolean = true;
  private revision: number = 0;
  private poll: number = -1;
  private expiry: number = -1;
  private deadline: number = -1;
  private expiresAt: number = 0;

  constructor(channel: Channel, now: () => number, emit: (value: Screen) => void) {
    this.channel = channel;
    this.now = now;
    this.emit = emit;
  }

  private show(mode: Mode, hint: string = '', warning: boolean = false, busy: string = ''): void {
    const next = new Screen();
    next.mode = mode;
    next.hint = hint;
    next.warning = warning;
    next.busy = busy;
    if (mode === 'desk') {
      if (this.legacy) {
        next.view = this.legacy;
      }
      if (this.fleet) {
        next.fleet = this.fleet;
      }
      next.updated = busy ? this.screen.updated : clockText();
    }
    this.screen = next;
    this.emit(next);
  }

  private stopRequest(): void {
    this.revision++;
    clearTimeout(this.poll);
    clearTimeout(this.deadline);
    this.poll = -1;
    this.deadline = -1;
    this.channel.cancel();
  }

  private forget(): void {
    this.stopRequest();
    clearTimeout(this.expiry);
    this.expiry = -1;
    this.pending = undefined;
    this.identity = undefined;
    this.bearer = '';
    this.spentTicket = '';
    this.expiresAt = 0;
    this.phase = 'ready';
    this.legacy = undefined;
    this.fleet = undefined;
    this.submitted = undefined;
  }

  leave(): void {
    this.foreground = false;
    this.forget();
    this.screen = new Screen();
  }

  hide(): void {
    this.foreground = false;
    const state = this.screen;
    this.stopRequest();
    if (this.bearer) {
      if (state.mode === 'unconfirmed') {
        this.show('unconfirmed', '尚未确认服务端已解除配对。可再次发送解除请求。', true);
      } else {
        this.show('locked', '窗口已离开前台。请重新验证连接后再查看项目。');
      }
    } else if (state.busy) {
      this.forget();
      this.show('gate', '配对已中断，文件可能已被使用。请重新生成并选择文件。', true);
    }
  }

  resume(): void {
    this.foreground = true;
    this.expired();
  }

  prepare(file?: PairFile): void {
    if (this.bearer || this.screen.busy) {
      return;
    }
    this.pending = file;
    this.show(file ? 'confirm' : 'gate');
  }

  private expired(): boolean {
    if (!this.bearer || this.now() < this.expiresAt) {
      return false;
    }
    this.forget();
    this.show('gate', '本机会话已到时，请用启动器生成新文件再配对。', true);
    return true;
  }

  private fail(route: Route, status: Status): void {
    this.stopRequest();
    if (status === 'expired') {
      this.forget();
      this.show('gate', route === '/pair' ? '文件已失效或已使用。请生成新文件。' :
        '服务已拒绝此会话，可能已到期或已撤销。请重新配对。', true);
    } else if (route === '/pair') {
      this.forget();
      this.show('gate', failureText(status) + ' 配对未完成，请重新读取有效文件。', true);
    } else if (route === '/revoke') {
      this.show('unconfirmed', failureText(status) + ' 尚未确认服务端已解除配对。', true);
    } else {
      const uncertain = isAction(route);
      this.show('locked', failureText(status) + (uncertain ? ' 操作可能已提交，重试时只查询结果。' : ''), true);
    }
  }

  // A late completion may never publish state, start a follow-up or clear a
  // newer request. Also bound total wait if the native handle stops responding.
  private async call(route: Route, id: number, identity: Identity, token: string,
    turn?: Turn): Promise<Response | undefined> {
    this.deadline = setTimeout(() => {
      if (this.revision === id) {
        this.fail(route, 'timeout');
      }
    }, 8000);
    try {
      const result = await this.channel.send(route, identity, token, turn, this.fleet?.v);
      if (this.revision !== id || !this.foreground || this.expired()) {
        return undefined;
      }
      return result;
    } catch {
      if (this.revision === id) {
        this.fail(route, 'offline');
      }
      return undefined;
    } finally {
      if (this.revision === id) {
        clearTimeout(this.deadline);
        this.deadline = -1;
      }
    }
  }

  async connect(): Promise<void> {
    const file = this.pending;
    if (!this.foreground || !file || this.screen.mode !== 'confirm' || this.screen.busy) {
      return;
    }
    this.pending = undefined;
    this.stopRequest();
    const id = this.revision;
    const identity: Identity = { ca: file.ca, pin: file.pin };
    this.show('confirm', '', false, '验证本机服务中…');
    const started = this.now();
    const reply = await this.call('/pair', id, identity, file.ticket);
    if (!reply || id !== this.revision) {
      return;
    }
    if (reply.status !== 'ok') {
      this.fail('/pair', reply.status);
      return;
    }
    try {
      this.bearer = parseSession(reply.body, file.ticket);
    } catch {
      this.fail('/pair', 'invalid');
      return;
    }
    this.identity = identity;
    this.spentTicket = file.ticket;
    this.expiresAt = started + SESSION_MS;
    this.expiry = setTimeout(() => {
      this.expired();
    }, Math.max(0, this.expiresAt - this.now()));
    this.show('locked', '', false, '读取工作台…');
    await this.fetchView('/desk', id, identity);
  }

  async turn(member: string, op: Operation, text: string, topic?: number): Promise<void> {
    const view = this.fleet;
    if (!this.foreground || !this.bearer || !this.identity || this.expired() || this.screen.mode !== 'desk' ||
      this.screen.busy || !view || !canTurn(view, memberIndex(member))) {
      return;
    }
    const request: Turn = { seq: view.seq + 1, id: member, op: op, text: text };
    try {
      if (topic !== undefined) {
        check(view.v === 3 && topic <= topicCount(view) + 1);
        request.topic = topic;
      }
      encodeTurn(request, this.bearer, this.identity.pin, view.v);
      check(!text.includes(this.spentTicket));
    } catch {
      this.show('desk', '输入不符合要求，未发送。请检查长度、字符及敏感信息。', true);
      return;
    }
    this.stopRequest();
    this.submitted = request;
    this.show('desk', '', false, '正在提交…');
    await this.fetchView('/turn', this.revision, this.identity);
  }

  async run(route: Route): Promise<void> {
    if (!this.foreground || !this.bearer || !this.identity || this.expired()) {
      return;
    }
    const mode = this.screen.mode;
    if ((this.screen.busy && (route !== '/revoke' || mode === 'unconfirmed')) ||
      (mode === 'unconfirmed' && route !== '/revoke') ||
      (route !== '/desk' && route !== '/revoke' &&
        (mode !== 'desk' || !this.legacy || !allowsAction(route, this.phase)))) {
      return;
    }
    this.stopRequest();
    const id = this.revision;
    if (route === '/revoke') {
      this.show('unconfirmed', '', false, '正在解除配对…');
      const reply = await this.call(route, id, this.identity, this.bearer);
      if (!reply || this.revision !== id) {
        return;
      }
      if (reply.status !== 'ok') {
        this.fail(route, reply.status);
        return;
      }
      try {
        checkRevoked(reply.body);
      } catch {
        this.fail(route, 'invalid');
        return;
      }
      this.forget();
      this.show('gate', '服务端已解除配对，本机会话已清除。已分派的工作可能仍在运行。');
      return;
    }
    const busy = route === '/desk' ? '正在刷新…' : '正在提交…';
    this.show(mode, '', false, busy);
    await this.fetchView(route, id, this.identity);
  }

  private async fetchView(route: Route, id: number, identity: Identity): Promise<void> {
    const reply = await this.call(route, id, identity, this.bearer, route === '/turn' ? this.submitted : undefined);
    if (!reply || this.revision !== id) {
      return;
    }
    if (reply.status === 'conflict' && isAction(route)) {
      this.show('locked', '', false, '状态已变化，正在同步…');
      await this.fetchView('/desk', id, identity);
      return;
    }
    if (reply.status !== 'ok') {
      this.fail(route, reply.status);
      return;
    }
    let polling = false;
    let unrecorded = false;
    try {
      // Only the first valid GET selects the session protocol. A reconnect
      // must still match the last verified view and the outstanding request.
      if (this.fleet || (!this.legacy && [2, 3].includes((JSON.parse(reply.body) as Desk).v))) {
        const current = parseFleet(reply.body, this.bearer, identity.pin);
        verifyFleet(this.fleet, current, route, this.submitted);
        check(!JSON.stringify(current).includes(this.spentTicket));
        unrecorded = this.submitted !== undefined && current.seq < this.submitted.seq;
        this.fleet = current;
        this.submitted = undefined;
        polling = current.phase === 'busy';
      } else {
        const view = parseDesk(reply.body, this.bearer, identity.pin);
        check(!JSON.stringify(view).includes(this.spentTicket));
        verifyProgress(this.phase, route, view.phase);
        if (this.legacy) {
          checkHistory(this.legacy, view);
        }
        this.phase = view.phase;
        this.legacy = view;
        polling = working(view.phase);
      }
    } catch {
      this.fail(route, 'invalid');
      return;
    }
    this.show('desk', unrecorded ? '未查到刚才的操作，未自动重发。请先核对历史。' : '', unrecorded);
    if (polling) {
      this.poll = setTimeout(() => {
        if (id === this.revision && this.foreground && this.screen.mode === 'desk') {
          this.run('/desk');
        }
      }, 1800);
    }
  }

  discard(): void {
    if (this.screen.mode === 'unconfirmed' && !this.screen.busy) {
      this.forget();
      this.show('gate', '仅清除了本机会话。服务端未确认撤销，请关闭本次离线启动器。', true);
    }
  }
}
