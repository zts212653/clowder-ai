import { common } from '@kit.AbilityKit';
import { systemDateTime } from '@kit.BasicServicesKit';
import { KeyCode } from '@kit.InputKit';
import { choosePair, LocalChannel } from '../LocalIO';
import { Screen, Session } from '../Session';
import {
  canTurn, CATALOG, draftBytes, draftError, Member, memberIndex, MemberSpec, MemberState, Operation,
  topicCount, TOPIC_LIMIT, TURN_LIMIT, TurnResult, TurnState
} from '../Fleet';
import { Panel, INK, SLATE, TEAL, PALE, PAPER, LINE, RUST, INDIGO, LILAC } from './Panel';
import { header, gate, refreshButton, emptyResult } from './Pairing';
import { desk } from './FixedProject';
import { stateColor, statusName, stateNote } from './MemberLabels';

const TWO_PANES: number = 780;
const THREE_PANES: number = 1020;

function elapsed(): number {
  try {
    return systemDateTime.getUptime(systemDateTime.TimeType.STARTUP);
  } catch {
    return Date.now();
  }
}

function newDrafts(count: number = 1): string[] {
  return new Array<string>(CATALOG.length * count).fill('');
}

@Entry
@Component
struct Index {
  @State private screen: Screen = new Screen();
  @State private widthVp: number = 980;
  @State private heightVp: number = 680;
  @State private tab: number = 0;
  @State private choosing: boolean = false;
  @State private fileNotice: string = '';
  @State private simulator: boolean = false;
  @State private messagesVersion: number = 0;
  @State private selected: number = 0;
  @State private choosingMember: boolean = false;
  @State private topic: number = 1;
  @State private drafts: string[] = newDrafts();
  @State private editorVersion: number = 0;
  private recipients: number[] = [];
  private results: Scroller = new Scroller();
  private roster: Scroller = new Scroller();
  private alive: boolean = true;
  private scrollTask: number = -1;
  private session: Session = new Session(new LocalChannel(), elapsed, (next: Screen) => {
    const before = this.screen;
    this.screen = next;
    if (next.mode !== 'desk') {
      this.tab = 0;
      this.choosingMember = false;
      this.selected = 0;
      this.topic = 1;
      this.recipients = [];
      this.drafts = newDrafts();
      this.editorVersion++;
      clearTimeout(this.scrollTask);
    } else if (next.fleet.members.length) {
      const fleet = next.fleet;
      const last = fleet.messages[fleet.seq - 1];
      if (!before.fleet.members.length) {
        const found = fleet.members.findIndex((item: Member): boolean => item.state !== 'absent');
        this.topic = last?.topic ?? 1;
        this.drafts = newDrafts(fleet.v === 3 ? TOPIC_LIMIT : 1);
        this.recipients = [];
        for (const item of fleet.messages) {
          this.recipients[(item.topic ?? 1) - 1] = memberIndex(item.id);
        }
        this.selected = this.recipients[this.topic - 1] ?? Math.max(found, 0);
        this.recipients[this.topic - 1] = this.selected;
      }
      if (last && fleet.seq > before.fleet.seq && last.op === 'chat') {
        const slot = ((last.topic ?? 1) - 1) * CATALOG.length + memberIndex(last.id);
        this.drafts[slot] = '';
        if (slot === this.draftIndex()) {
          this.editorVersion++;
        }
      }
      if (last && (last.topic ?? 1) === this.topic &&
        (fleet.seq !== before.fleet.seq || fleet.phase !== before.fleet.phase)) {
        this.scrollResults(Edge.Bottom);
      }
    } else if (before.mode !== 'desk' || JSON.stringify(before.view.messages) !== JSON.stringify(next.view.messages)) {
      this.messagesVersion++;
      const messages = next.view.messages;
      if (messages.length && messages[messages.length - 1].role !== 'user') {
        this.tab = 0;
      }
      if (this.tab === 0) {
        this.scrollResults(Edge.Bottom);
      }
    }
  });

  // Global builders read current state on every redraw and keep the session owned by this page.
  private panel: Panel = {
    screen: (): Screen => this.screen,
    widthVp: (): number => this.widthVp,
    heightVp: (): number => this.heightVp,
    tab: (): number => this.tab,
    choosing: (): boolean => this.choosing,
    fileNotice: (): string => this.fileNotice,
    simulator: (): boolean => this.simulator,
    messagesVersion: (): number => this.messagesVersion,
    choose: (sandbox: boolean): void => { this.choose(sandbox); },
    followChat: (): void => { this.followChat(); },
    selectTab: (index: number): void => { this.selectTab(index); },
    results: this.results,
    session: this.session
  };

  onPageHide(): void {
    this.session.hide();
  }

  onPageShow(): void {
    this.session.resume();
  }

  aboutToDisappear(): void {
    this.alive = false;
    clearTimeout(this.scrollTask);
    this.session.leave();
    this.drafts = newDrafts();
    this.screen = new Screen();
  }

  private scrollResults(edge: Edge): void {
    clearTimeout(this.scrollTask);
    this.scrollTask = setTimeout(() => {
      if (this.alive && this.screen.mode === 'desk') {
        try {
          this.results.scrollEdge(edge);
        } catch {
          // A resize can detach the scroller between layouts.
        }
      }
    }, 50);
  }

  private selectTab(index: number): void {
    this.tab = index;
    this.scrollResults(index === 0 ? Edge.Bottom : Edge.Top);
  }

  private followChat(): void {
    // A poll can finish before the new bubbles or the resized panel are
    // measured. Re-align after layout, never after an ordinary scroll.
    if (this.alive && this.screen.mode === 'desk' && this.tab === 0) {
      this.scrollResults(Edge.Bottom);
    }
  }

  private browseResult(event: KeyEvent): boolean {
    if (this.screen.mode !== 'desk' || event.type !== KeyType.Down ||
      (event.keyCode !== KeyCode.KEYCODE_PAGE_UP && event.keyCode !== KeyCode.KEYCODE_PAGE_DOWN)) {
      return false;
    }
    try {
      const target = this.choosingMember && this.widthVp < TWO_PANES ? this.roster : this.results;
      target.scrollPage({ next: event.keyCode === KeyCode.KEYCODE_PAGE_DOWN, animation: false });
      return true;
    } catch {
      return false;
    }
  }

  private selectMember(index: number): void {
    if (this.screen.mode === 'desk' && this.screen.fleet.members[index]) {
      if (this.selected !== index) {
        this.editorVersion++;
      }
      this.selected = index;
      this.recipients[this.topic - 1] = index;
      this.choosingMember = false;
    }
  }

  // One memory-only slot per (topic, member). An independent generation
  // invalidates a late IME event even if the same slot was reopened.
  private draftIndex(): number {
    return (this.topic - 1) * CATALOG.length + this.selected;
  }

  private hasDraft(number: number): boolean {
    return this.drafts.slice((number - 1) * CATALOG.length, number * CATALOG.length)
      .some((text: string): boolean => text.length > 0);
  }

  private visibleTopics(): number[] {
    const count = topicCount(this.screen.fleet);
    const items: number[] = [];
    for (let i = 1; i <= count; i++) {
      items.push(i);
    }
    if (count < TOPIC_LIMIT && (this.topic === count + 1 || this.hasDraft(count + 1))) {
      items.push(count + 1);
    }
    return items;
  }

  private canCreate(): boolean {
    const view = this.screen.fleet;
    const count = topicCount(view);
    return this.screen.mode === 'desk' && view.v === 3 && !this.screen.busy && view.phase === 'idle' &&
      this.topic <= count && count < TOPIC_LIMIT && view.seq < TURN_LIMIT && this.availableCount() > 0;
  }

  private selectTopic(number: number): void {
    const view = this.screen.fleet;
    const count = topicCount(view);
    if (this.screen.mode !== 'desk' || view.v !== 3 || number < 1 || number > TOPIC_LIMIT ||
      number > count + 1 || (number > count && !this.canCreate() && !this.hasDraft(number))) {
      return;
    }
    if (this.topic !== number) {
      this.editorVersion++;
    }
    this.topic = number;
    this.selected = this.recipients[number - 1] ?? this.selected;
    this.recipients[number - 1] = this.selected;
    this.choosingMember = false;
    this.scrollResults(Edge.Bottom);
  }

  private createTopic(): void {
    if (this.canCreate()) {
      this.selectTopic(topicCount(this.screen.fleet) + 1);
    }
  }

  private historyFor(number: number): TurnResult[] {
    const view = this.screen.fleet;
    return view.v === 3 ? view.messages.filter((item: TurnResult): boolean => item.topic === number) : view.messages;
  }

  private topicTitle(number: number): string {
    const items = this.historyFor(number);
    const first = items.find((item: TurnResult): boolean => item.op === 'chat');
    return first ? first.text.trim().replace(/\s+/g, ' ') : items.length ? '协议检测' : '等待首次操作';
  }

  private topicBadge(number: number): string {
    const items = this.historyFor(number);
    if (items.length && items[items.length - 1].state === 'busy') {
      return '处理中';
    }
    return this.hasDraft(number) ? '草稿' : items.length ? items.length.toString() + ' 次' : '待建立';
  }

  private restoreText(): string {
    const restored = this.screen.fleet.restored ?? -1;
    if (restored < 0) {
      return '临时模式 · 不保存';
    }
    return restored > 0 ? '已恢复 ' + restored.toString() + ' 条' : '已启用保存';
  }

  // A member's status is global. It may come from the previous startup
  // or a different topic even when the selected history is empty.
  private memberNote(): string {
    const view = this.screen.fleet;
    if (view.v === 3) {
      for (let i = view.seq - 1; i >= 0; i--) {
        const item = view.messages[i];
        if (item.id === CATALOG[this.selected].id && item.topic) {
          const origin = '话题 ' + item.topic.toString();
          if (item.seq <= (view.restored ?? 0)) {
            return origin + ' 的历史记录，本次启动尚未调用该成员。';
          }
          if (item.topic !== this.topic) {
            return '该成员的最近结果来自' + origin + '，切换后可查看。';
          }
          break;
        }
      }
    }
    return stateNote(this.memberState(this.selected));
  }

  private memberState(index: number): MemberState | TurnState {
    const fleet = this.screen.fleet;
    const item = fleet.members[index];
    if (!item) {
      return 'absent';
    }
    return fleet.phase === 'busy' && fleet.messages[fleet.seq - 1].id === item.id ? 'busy' : item.state;
  }

  private runningName(): string {
    const fleet = this.screen.fleet;
    if (fleet.phase !== 'busy') {
      return '';
    }
    const last = fleet.messages[fleet.seq - 1];
    return (last.topic ? '话题 ' + last.topic.toString() + ' · ' : '') + CATALOG[memberIndex(last.id)].name;
  }

  private availableCount(): number {
    return this.screen.fleet.members.filter((item: Member): boolean => item.state !== 'absent').length;
  }

  private maySubmit(): boolean {
    return this.screen.mode === 'desk' && !this.screen.busy && canTurn(this.screen.fleet, this.selected);
  }

  private submit(op: Operation): void {
    if (!this.maySubmit()) {
      return;
    }
    const text = op === 'chat' ? this.drafts[this.draftIndex()] : '';
    if (op === 'chat' && draftError(text)) {
      return;
    }
    this.session.turn(CATALOG[this.selected].id, op, text, this.screen.fleet.v === 3 ? this.topic : undefined);
  }

  private composeKey(event: KeyEvent, index: number): boolean {
    if (event.type !== KeyType.Down || index !== this.draftIndex() ||
      (event.keyCode !== KeyCode.KEYCODE_ENTER && event.keyCode !== KeyCode.KEYCODE_NUMPAD_ENTER) ||
      !event.getModifierKeyState || !event.getModifierKeyState(['ctrl'])) {
      return false;
    }
    this.submit('chat');
    return true;
  }

  private draftHint(): string {
    const text = this.drafts[this.draftIndex()];
    const size = draftBytes(text);
    const problem = text.length ? draftError(text) : '';
    const usage = size < 0 ? '' : size.toString() + ' / 1024 B';
    if (problem) {
      return problem + '  ' + usage;
    }
    return usage + (this.widthVp >= 560 ? '    Ctrl + Enter 发送' : '');
  }

  private async choose(sandbox: boolean): Promise<void> {
    if (this.choosing || this.screen.mode !== 'gate') {
      return;
    }
    this.fileNotice = '';
    this.choosing = true;
    this.session.prepare();
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
      const file = await choosePair(context, sandbox);
      if (this.alive && file) {
        this.simulator = sandbox;
        this.session.prepare(file);
      }
    } catch {
      if (this.alive) {
        this.fileNotice = sandbox ?
          '无法读取模拟器配对文件。请确认已将有效的 pc-pair.json 放入本应用文件目录。' :
          '未能读取配对文件。请重新选择启动器生成的 UTF-8 JSON 文件，大小不超过 8 KB。';
      }
    } finally {
      if (this.alive) {
        this.choosing = false;
      }
    }
  }

  @Builder
  private memberButton(index: number) {
    Button({ type: ButtonType.Normal }) {
      Row({ space: 9 }) {
        Circle({ width: 7, height: 7 }).fill(this.memberState(index) === 'absent' ? '#BDC9C6' :
          this.memberState(index) === 'found' ? '#728684' : stateColor(this.memberState(index)))
        Column({ space: 3 }) {
          Text(CATALOG[index].name).fontSize(14).fontColor(this.selected === index ? TEAL : INK)
            .fontWeight(this.selected === index ? FontWeight.Bold : FontWeight.Medium)
            .maxLines(1).minFontSize(11).maxFontSize(14)
          Text(CATALOG[index].binary + '  ·  ' + CATALOG[index].protocol)
            .fontFamily('monospace').fontSize(11).fontColor(SLATE).maxLines(1)
        }.alignItems(HorizontalAlign.Start).layoutWeight(1)
        Text(statusName(this.memberState(index))).id('state-' + CATALOG[index].id)
          .fontSize(12).fontColor(stateColor(this.memberState(index)))
      }.width('100%')
    }
    .id('member-' + CATALOG[index].id).width('100%').height(52).padding({ left: 11, right: 11 }).borderRadius(9)
    .backgroundColor(this.selected === index ? PALE : Color.White)
    .accessibilityText(CATALOG[index].name + '，' + statusName(this.memberState(index)) +
      (this.selected === index ? '，已选中' : ''))
    .onClick(() => { this.selectMember(index); })
  }

  @Builder
  private memberList() {
    Column({ space: 7 }) {
      Row({ space: 9 }) {
        Text('成员').fontSize(17).fontColor(INK).fontWeight(FontWeight.Bold)
        Text('找到 ' + this.availableCount().toString() + ' / 16').fontSize(13).fontColor(SLATE)
        Blank()
        if (this.widthVp < TWO_PANES) {
          Button('返回', { type: ButtonType.Normal }).id('backToChat').fontSize(13).height(32)
            .fontColor(TEAL).backgroundColor(PALE).borderRadius(8).onClick(() => { this.choosingMember = false; })
            .keyboardShortcut(FunctionKey.ESC, [], () => { this.choosingMember = false; })
        }
      }.width('100%').height(38).padding({ left: 10, right: 8 })
      Divider().color(LINE)
      Scroll(this.roster) {
        Column({ space: 2 }) {
          ForEach(CATALOG, (_spec: MemberSpec, index: number) => {
            this.memberButton(index)
          }, (spec: MemberSpec) => spec.id)
        }.width('100%')
      }.id('roster').width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto).focusable(true)
      Divider().color(LINE)
      Text('找到程序仅代表启动时检测到文件。').fontSize(12).fontColor(SLATE).lineHeight(20)
        .width('100%').padding({ left: 9, right: 9 })
    }.height('100%').width('100%').backgroundColor(Color.White).padding(10)
    .border({ width: 1, color: LINE }).borderRadius(14)
  }

  @Builder
  private newTopicButton(full: boolean) {
    Button(this.hasDraft(topicCount(this.screen.fleet) + 1) && this.topic <= topicCount(this.screen.fleet) ?
      '回草稿' : (full ? '＋  新建话题' : '＋ 新建'), { type: ButtonType.Normal })
      .id('newTopic').width(full ? '100%' : 66).height(full ? 38 : 32).borderRadius(9)
      .fontColor(Color.White).backgroundColor(TEAL).fontSize(full ? 14 : 13).enabled(this.canCreate())
      .accessibilityText('新建话题或返回草稿，Ctrl + N')
      .onClick(() => { this.createTopic(); })
      .keyboardShortcut('N', [ModifierKey.CTRL], () => { this.createTopic(); })
  }

  @Builder
  private topicList() {
    Column({ space: 10 }) {
      Row() {
        Text('话题').fontColor(INK).fontSize(17).fontWeight(FontWeight.Bold)
        Blank()
        Text(topicCount(this.screen.fleet).toString() + ' / 6').fontColor(SLATE).fontSize(13)
      }.width('100%').height(36).padding({ left: 8, right: 8 })
      this.newTopicButton(true)
      Scroll() {
        Column({ space: 5 }) {
          ForEach(this.visibleTopics(), (number: number) => {
            Button({ type: ButtonType.Normal }) {
              Column({ space: 6 }) {
                Row() {
                  Text('话题 ' + number.toString()).fontWeight(FontWeight.Bold).fontSize(14)
                    .fontColor(this.topic === number ? TEAL : INK)
                  Blank()
                  Text(this.topicBadge(number)).fontColor(this.hasDraft(number) ? INDIGO : SLATE).fontSize(12)
                }.width('100%')
                Text(this.topicTitle(number)).fontColor(SLATE).fontSize(13).width('100%').maxLines(1)
                  .enableDataDetector(false).draggable(false).textOverflow({ overflow: TextOverflow.Ellipsis })
              }.width('100%').alignItems(HorizontalAlign.Start)
            }.id('topic-' + number.toString()).width('100%').height(63).padding(10).borderRadius(9)
            .backgroundColor(this.topic === number ? PALE : Color.White)
            .accessibilityText('话题 ' + number.toString() + '，' + this.topicBadge(number) +
              (this.topic === number ? '，已选中' : ''))
            .onClick(() => { this.selectTopic(number); })
            .keyboardShortcut(number.toString(), [ModifierKey.CTRL], () => { this.selectTopic(number); })
          }, (number: number) => number.toString())
        }.width('100%')
      }.layoutWeight(1).width('100%').align(Alignment.Top).scrollBar(BarState.Auto)
      Divider().color(LINE)
      Text('Ctrl + N 新建 · Ctrl + 数字切换').width('100%').fontSize(12).fontColor(SLATE)
        .textAlign(TextAlign.Center)
    }.id('topicList').width(this.widthVp >= 1250 ? 220 : 183).height('100%').padding(10)
    .backgroundColor(Color.White).border({ width: 1, color: LINE }).borderRadius(14)
  }

  @Builder
  private topicStrip() {
    Row({ space: 5 }) {
      ForEach(this.visibleTopics(), (number: number) => {
        Button((this.visibleTopics().length <= 3 || (this.widthVp >= 520 && this.widthVp < TWO_PANES) ?
          '话题 ' : '') + number.toString() +
          (this.hasDraft(number) ? ' •' : ''), { type: ButtonType.Normal })
          .id('topic-' + number.toString()).layoutWeight(1).height(32).padding(2).borderRadius(8)
          .fontSize(13).fontWeight(this.topic === number ? FontWeight.Bold : FontWeight.Medium)
          .backgroundColor(this.topic === number ? PALE : '#F3F6F5').fontColor(this.topic === number ? TEAL : SLATE)
          .accessibilityText('话题 ' + number.toString() + '，' + this.topicBadge(number) +
            (this.topic === number ? '，已选中' : ''))
          .onClick(() => { this.selectTopic(number); })
          .keyboardShortcut(number.toString(), [ModifierKey.CTRL], () => { this.selectTopic(number); })
      }, (number: number) => number.toString())
      this.newTopicButton(false)
    }.id('topicStrip').width('100%').padding({ left: 10, right: 10, top: 8 })
  }

  @Builder
  private conversationHeader() {
    Column({ space: 8 }) {
      Row({ space: 7 }) {
        Text(CATALOG[this.selected].name).id('recipient').fontSize(this.widthVp < 460 ? 16 : 19)
          .fontWeight(FontWeight.Bold).fontColor(INK).layoutWeight(1).maxLines(1)
          .minFontSize(11).maxFontSize(this.widthVp < 460 ? 16 : 19).textOverflow({ overflow: TextOverflow.Ellipsis })
        if (this.widthVp < TWO_PANES) {
          Button('换成员', { type: ButtonType.Normal }).id('members').height(34).borderRadius(8)
            .padding({ left: 9, right: 9 }).backgroundColor(PALE).fontColor(TEAL).fontSize(13)
            .onClick(() => { this.choosingMember = true; })
            .keyboardShortcut('M', [ModifierKey.CTRL], () => { this.choosingMember = true; })
        }
        Button('检测', { type: ButtonType.Normal }).id('probe').height(34).borderRadius(8)
          .padding({ left: 12, right: 12 }).fontSize(13)
          .backgroundColor(LILAC).fontColor(INDIGO).enabled(this.maySubmit())
          .accessibilityText('检测 ' + CATALOG[this.selected].name + ' 的协议')
          .onClick(() => { this.submit('probe'); })
        refreshButton(this.panel)
      }.width('100%')
      Row({ space: 6 }) {
        if (this.screen.fleet.v === 3) {
          Text('话题 ' + this.topic.toString()).id('currentTopic').fontWeight(FontWeight.Bold)
            .fontSize(13).fontColor(TEAL)
        }
        Text(statusName(this.memberState(this.selected))).id('memberStatus').fontWeight(FontWeight.Medium)
          .fontSize(12).fontColor(stateColor(this.memberState(this.selected)))
        Text(CATALOG[this.selected].binary + '  ·  ' + CATALOG[this.selected].protocol)
          .fontSize(12).fontFamily('monospace').fontColor(SLATE).maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        Text(this.screen.fleet.seq.toString() + ' / ' + TURN_LIMIT.toString() + ' 次').id('turnCount')
          .fontSize(12).fontColor(SLATE)
      }.width('100%')
      if (this.screen.fleet.phase === 'busy') {
        Row({ space: 6 }) {
          LoadingProgress().width(16).height(16).color(INDIGO)
          Text('等待 ' + this.runningName() + ' 返回，自动刷新中').layoutWeight(1).fontSize(13).fontColor(INDIGO)
        }.width('100%')
      } else {
        Text(this.screen.busy || this.screen.hint || (this.screen.fleet.seq === TURN_LIMIT ?
          (this.screen.fleet.v === 3 ? '已满 12 次。可切换话题查看历史。' :
          '已满 12 次。可查看历史，重新启动并配对后可继续。') : this.memberNote()))
          .id('memberNote').fontSize(13).lineHeight(19).width('100%')
          .fontColor(this.screen.warning ? RUST : SLATE)
      }
    }.width('100%').padding(this.widthVp < 520 ? 10 : 16).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private historyItem(item: TurnResult) {
    Column({ space: 8 }) {
      Row({ space: 8 }) {
        Text('#' + item.seq.toString()).fontSize(12).fontFamily('monospace').fontColor(SLATE)
        Text((item.op === 'probe' ? '检测  ·  ' : '发给  ·  ') + CATALOG[memberIndex(item.id)].name)
          .fontSize(14).fontWeight(FontWeight.Bold).fontColor(INK).layoutWeight(1)
        Text(statusName(item.state)).fontSize(12).fontColor(stateColor(item.state))
      }.width('100%')
      if (item.op === 'chat') {
        Text(item.text).id('text-' + item.seq.toString()).fontSize(15).fontColor(INK)
          .width('100%').lineHeight(23).wordBreak(WordBreak.BREAK_ALL).enableDataDetector(false)
          .textSelectable(TextSelectableMode.SELECTABLE_FOCUSABLE).copyOption(CopyOptions.InApp).draggable(false)
      }
      if (item.state === 'replied') {
        Column({ space: 5 }) {
          Text(CATALOG[memberIndex(item.id)].name + '  ·  回复').fontSize(13).fontColor(TEAL)
            .fontWeight(FontWeight.Bold)
          Text(item.reply).id('reply-' + item.seq.toString()).width('100%').fontSize(15).fontColor(INK)
            .lineHeight(23).wordBreak(WordBreak.BREAK_ALL).enableDataDetector(false).draggable(false)
            .textSelectable(TextSelectableMode.SELECTABLE_FOCUSABLE).copyOption(CopyOptions.InApp)
        }.alignItems(HorizontalAlign.Start).padding(12).width('100%').borderRadius(9).backgroundColor(PALE)
      } else {
        Text(stateNote(item.state)).id('result-' + item.seq.toString()).fontSize(13).lineHeight(20)
          .fontColor(stateColor(item.state)).width('100%')
      }
    }.id('turn-' + item.seq.toString()).width('100%').alignItems(HorizontalAlign.Start)
    .padding(this.widthVp < 520 ? 11 : 15).borderRadius(11).backgroundColor('#F4F7F6')
  }

  @Builder
  private history() {
    Scroll(this.results) {
      Column({ space: 10 }) {
        if (this.historyFor(this.topic).length) {
          ForEach(this.historyFor(this.topic), (item: TurnResult) => {
            this.historyItem(item)
          }, (item: TurnResult) => item.seq.toString() + '-' + item.state)
        } else if (this.availableCount() === 0) {
          emptyResult(this.panel, '未找到成员程序', '请检查专用离线环境。启动器重启后需要重新配对。')
        } else if (this.screen.fleet.v === 3) {
          Text('首次检测或发送后建立话题。所有话题共用 12 次操作。')
            .width('100%').fontSize(14).lineHeight(22).fontColor(SLATE).padding(12)
            .backgroundColor(PAPER).borderRadius(9)
        } else {
          emptyResult(this.panel, '临时话题', '检测只验证协议。发送文字后，成员的回复会显示在这里。每次检测或发送占用一次。')
        }
      }.width('100%').padding(this.widthVp < 520 ? 9 : 16)
      .onSizeChange(() => { this.followChat(); })
    }.id('history').width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto).focusable(true)
    .onSizeChange(() => { this.followChat(); })
  }

  @Builder
  private editor(index: number, version: number) {
    TextArea({ text: this.drafts[index], placeholder: '发给 ' + CATALOG[this.selected].name + '，请勿输入凭据或个人资料' })
      .id('compose').width('100%').height(this.heightVp < 580 ? 56 : 82)
      .fontSize(15).fontColor(INK).placeholderColor(SLATE).borderRadius(10).backgroundColor('#F3F6F5')
      .padding(10).enterKeyType(EnterKeyType.NEW_LINE).enableAutoFill(false).copyOption(CopyOptions.InApp)
      .enabled(this.maySubmit()).accessibilityText('给 ' + CATALOG[this.selected].name + ' 输入文字')
      .onChange((value: string) => {
        if (version === this.editorVersion && this.draftIndex() === index && this.maySubmit()) {
          this.drafts[index] = value;
        }
      })
      .onKeyPreIme((event: KeyEvent): boolean => version === this.editorVersion && this.composeKey(event, index))
  }

  @Builder
  private composer() {
    Column({ space: 6 }) {
      ForEach([this.editorVersion], (version: number) => {
        this.editor(this.draftIndex(), version)
      }, (version: number) => version.toString())
      Row({ space: 8 }) {
        Text(this.draftHint()).id('draftHint').fontSize(12).layoutWeight(1)
          .fontColor(this.drafts[this.draftIndex()].length && draftError(this.drafts[this.draftIndex()]) ? RUST : SLATE)
        Button('发送', { type: ButtonType.Normal }).id('send').width(82).height(35).borderRadius(9)
          .fontSize(14).fontColor(Color.White).backgroundColor(TEAL)
          .enabled(this.maySubmit() && draftError(this.drafts[this.draftIndex()]) === '')
          .accessibilityText('发送给 ' + CATALOG[this.selected].name)
          .onClick(() => { this.submit('chat'); })
      }.width('100%')
    }.width('100%').padding(this.widthVp < 520 ? 9 : 13)
  }

  @Builder
  private conversation() {
    Column() {
      if (this.screen.fleet.v === 3 && this.widthVp < THREE_PANES) {
        this.topicStrip()
      }
      this.conversationHeader()
      Divider().color(LINE)
      this.history()
      Divider().color(LINE)
      this.composer()
      if (this.screen.fleet.v === 3) {
        Row({ space: 9 }) {
          Text(this.restoreText()).id('restoreStatus').fontWeight(FontWeight.Bold).fontSize(12).fontColor(TEAL)
          Text(this.widthVp < 460 ? '证书已验证 · 可模拟' : '离线实验 · 可使用模拟模型').fontSize(12).fontColor(SLATE)
        }.width('100%').height(27).justifyContent(FlexAlign.Center).backgroundColor('#F1F7F5')
      } else {
        Text((this.widthVp < 460 ? '已验证证书  ·  ' : '') + '离线实验  ·  可使用模拟模型  ·  临时话题')
          .fontSize(12).fontColor(TEAL).height(26).width('100%').backgroundColor('#F1F7F5')
          .textAlign(TextAlign.Center)
      }
    }.width('100%').height('100%').backgroundColor(Color.White)
    .border({ width: 1, color: LINE }).borderRadius(14).clip(true)
  }

  @Builder
  private fleetDesk() {
    if (this.screen.fleet.v === 3 && this.widthVp >= THREE_PANES) {
      Row({ space: 13 }) {
        this.topicList()
        Column() {
          this.conversation()
        }.layoutWeight(1).height('100%')
        Column() {
          this.memberList()
        }.width(this.widthVp > 1150 ? 290 : 260).height('100%')
      }.width('100%').layoutWeight(1).padding(15).alignItems(VerticalAlign.Top)
    } else if (this.widthVp >= TWO_PANES) {
      Row({ space: 16 }) {
        Column() {
          this.memberList()
        }.width(this.widthVp > 1150 ? 309 : 275).height('100%')
        Column() {
          this.conversation()
        }.layoutWeight(1).height('100%')
      }.width('100%').layoutWeight(1).padding(17).alignItems(VerticalAlign.Top)
    } else {
      Column() {
        if (this.choosingMember) {
          this.memberList()
        } else {
          this.conversation()
        }
      }.width('100%').layoutWeight(1).padding(9)
    }
  }

  build() {
    Column() {
      header(this.panel)
      if (this.screen.mode === 'desk') {
        if (this.screen.fleet.members.length) {
          this.fleetDesk()
        } else {
          desk(this.panel)
        }
      } else {
        gate(this.panel)
      }
    }
    .width('100%').height('100%').backgroundColor(PAPER)
    .onKeyEvent((event: KeyEvent): boolean => this.browseResult(event))
    .onAreaChange((_before: Area, area: Area) => {
      this.widthVp = Number(area.width);
      this.heightVp = Number(area.height);
      if (this.widthVp >= TWO_PANES) {
        this.choosingMember = false;
      }
    })
  }
}
