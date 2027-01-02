import { Panel, INK, SLATE, TEAL, PALE, PAPER, LINE, RUST, INDIGO, LILAC } from './Panel';
import { byteCount, hasReview, Message, Phase, working } from '../Protocol';
import { refreshButton, hint, emptyResult } from './Pairing';

function phaseText(phase: Phase): string {
  switch (phase) {
    case 'ready': return '等待执行';
    case 'writing': return '正在写入并测试';
    case 'written': return '写入完成';
    case 'reading': return '正在回读报告';
    case 'done': return '两步已完成';
    case 'reviewable': return 'Codex 已完成两步';
    case 'reviewing': return 'OpenCode 正在复核';
    case 'reviewed': return '复核通过 · 编号一致';
    case 'reviewFailed': return '复核未通过';
    case 'error': return '执行失败';
  }
}

function failed(phase: Phase): boolean {
  return phase === 'error' || phase === 'reviewFailed';
}

function reviewNote(phase: Phase): string {
  switch (phase) {
    case 'reviewable': return '点击后，仅允许 OpenCode 再读同一份 proof.txt，核对编号。';
    case 'reviewing': return 'OpenCode 启动可能较久，工作台会自动查询结果。';
    case 'reviewed': return 'OpenCode 从 proof.txt 读到的编号与 Codex 一致。';
    case 'reviewFailed': return 'OpenCode 未能确认编号。已保留 Codex 的结果，本轮无法重试。';
    default: return '';
  }
}

function author(message: Message): string {
  if (message.role === 'user') {
    return '固定任务';
  }
  return message.role === 'reviewer' ? 'OpenCode  ·  独立复核' : 'Codex  ·  工具反馈';
}

// Only the fixed button identity is passed by value. The generated ArkUI
// update callback must track the current screen, including after a poll.
@Builder
function runButton(ui: Panel, write: boolean) {
  Button(write ? (ui.screen().view.phase === 'writing' ? '正在写入…' : '写入并测试') :
    (ui.screen().view.phase === 'reading' ? '正在回读…' : '回读报告'), { type: ButtonType.Normal })
    .id(write ? 'write' : 'read')
    .height(ui.widthVp() < 860 ? 39 : 43).width('100%').fontSize(ui.widthVp() < 420 ? 13 : 15).borderRadius(10)
    .fontColor(ui.screen().view.phase === (write ? 'ready' : 'written') ? '#FFFFFF' : SLATE)
    .backgroundColor(ui.screen().view.phase === (write ? 'ready' : 'written') ? TEAL : '#E6EDEA')
    .enabled(ui.screen().view.phase === (write ? 'ready' : 'written') && !ui.screen().busy)
    .onClick(() => { ui.session.run(write ? '/write' : '/read'); })
}

@Builder
function reviewPanel(ui: Panel, wide: boolean) {
  Column({ space: 8 }) {
    if (wide) {
      Text('03    OpenCode 独立复核').fontSize(14).fontWeight(FontWeight.Medium)
        .fontColor(failed(ui.screen().view.phase) ? RUST : INDIGO)
    }
    Text(reviewNote(ui.screen().view.phase)).fontSize(13).lineHeight(20).width('100%')
      .fontColor(failed(ui.screen().view.phase) ? RUST : INK)
    if (ui.screen().view.phase === 'reviewable') {
      Button('让 OpenCode 复核', { type: ButtonType.Normal })
        .id('review').width('100%').height(wide ? 42 : 39).fontSize(15).borderRadius(10)
        .backgroundColor(INDIGO).fontColor(Color.White)
        .enabled(ui.screen().view.phase === 'reviewable' && !ui.screen().busy)
        .onClick(() => { ui.session.run('/review'); })
    }
  }
  .alignItems(HorizontalAlign.Start).width('100%').padding(wide ? 12 : 0).borderRadius(12)
  .backgroundColor(wide ? (failed(ui.screen().view.phase) ? '#FFF0E7' : LILAC) : Color.Transparent)
}

@Builder
function actionPanel(ui: Panel, wide: boolean) {
  Column({ space: wide ? 12 : 8 }) {
    if (wide) {
      Text('临时项目').fontSize(13).fontColor(SLATE).fontWeight(FontWeight.Medium)
      Text(ui.screen().view.project || '未命名项目').fontSize(22).fontWeight(FontWeight.Bold)
        .fontColor(INK).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis })
      Text(ui.screen().view.topic || '未命名话题').fontSize(14).fontColor(SLATE).lineHeight(21)
        .maxLines(3).textOverflow({ overflow: TextOverflow.Ellipsis })
      Divider().color(LINE)
      Text('01    Codex 写入 visitors.py 并测试').fontSize(14).fontColor(INK)
      runButton(ui, true)
      Text('02    Codex 回读 proof.txt').fontSize(14).fontColor(INK).margin({ top: 4 })
      runButton(ui, false)
    } else {
      Row({ space: 10 }) {
        Text(ui.screen().view.project || '未命名项目').fontSize(16).fontWeight(FontWeight.Bold)
          .fontColor(INK).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
        Text(ui.screen().view.topic || '未命名话题').fontSize(13).fontColor(SLATE).textAlign(TextAlign.End)
          .maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis }).layoutWeight(1)
      }.width('100%')
    }
    if (hasReview(ui.screen().view.phase)) {
      reviewPanel(ui, wide)
    } else if (!wide && ui.screen().view.phase !== 'error') {
      Row({ space: 9 }) {
        Column() {
          runButton(ui, true)
        }.layoutWeight(1)
        Column() {
          runButton(ui, false)
        }.layoutWeight(1)
      }.width('100%')
    }
    if (ui.screen().view.phase === 'error') {
      hint(ui, '工具执行失败，本轮已停止。请解除配对并重新启动离线实验。', true)
    } else if (wide && !hasReview(ui.screen().view.phase)) {
      Text('模型在本机模拟。点击后，Codex 只在临时项目中执行对应的固定任务。')
        .fontSize(13).lineHeight(21).fontColor(SLATE)
    }
    if (wide) {
      Divider().color(LINE)
      Text('本次配对最长有效 30 分钟。').fontSize(13).fontColor(SLATE).lineHeight(20)
    }
  }
  .alignItems(HorizontalAlign.Start).padding(wide ? 20 : 12).width('100%')
  .backgroundColor(Color.White).borderRadius(15).border({ width: 1, color: LINE })
}

@Builder
function taskStatus(ui: Panel) {
  Row({ space: 9 }) {
    if (working(ui.screen().view.phase) || ui.screen().busy) {
      LoadingProgress().width(18).height(18).color(TEAL)
    } else {
      Circle({ width: 8, height: 8 }).fill(failed(ui.screen().view.phase) ? RUST : TEAL)
    }
    Text(phaseText(ui.screen().view.phase))
      .fontSize(ui.widthVp() < 420 ? 13 : 15).fontWeight(FontWeight.Medium)
      .fontColor(failed(ui.screen().view.phase) ? RUST : INK)
    Blank()
    if (ui.widthVp() > 580) {
      Text((working(ui.screen().view.phase) ? '自动刷新  ·  ' : '更新于  ') + ui.screen().updated)
        .fontSize(12).fontColor(SLATE)
    }
    refreshButton(ui)
  }.width('100%').padding({ left: 15, right: 12, top: ui.widthVp() < 860 ? 7 : 13, bottom: ui.widthVp() < 860 ? 7 : 12 })
}

@Builder
function resultTab(ui: Panel, number: number, name: string) {
  Button({ type: ButtonType.Normal }) {
    Text(number === 0 ? name + ' ' + ui.screen().view.messages.length.toString() : name)
      .fontFamily(number === 0 ? 'HarmonyOS Sans' : 'monospace')
      .fontSize(ui.widthVp() < 410 ? 12 : 14).maxLines(1).minFontSize(10).maxFontSize(14)
      .fontWeight(ui.tab() === number ? FontWeight.Bold : FontWeight.Medium)
      .fontColor(ui.tab() === number ? TEAL : SLATE)
  }
  .id('tab' + number.toString()).height(38).layoutWeight(number === 0 ? 0.9 : 1.2)
  .padding(3).backgroundColor(ui.tab() === number ? PALE : Color.Transparent).borderRadius(8)
  .accessibilityText(name + (ui.tab() === number ? '，已选中' : ''))
  .onClick(() => { ui.selectTab(number); })
  .keyboardShortcut((number + 1).toString(), [ModifierKey.CTRL], () => { ui.selectTab(number); })
}

@Builder
function messageRow(ui: Panel, message: Message) {
  Column({ space: 9 }) {
    Text(author(message)).fontSize(13).fontWeight(FontWeight.Bold)
      .fontColor(message.role === 'user' ? SLATE : message.role === 'reviewer' ? INDIGO : TEAL)
    Text(message.text || '（空消息）').width('100%').fontSize(15).lineHeight(24).fontColor(INK)
      .copyOption(CopyOptions.InApp).textSelectable(TextSelectableMode.SELECTABLE_FOCUSABLE)
      .wordBreak(WordBreak.BREAK_ALL).enableDataDetector(false).draggable(false)
  }
  .width('100%').alignItems(HorizontalAlign.Start).padding(ui.widthVp() < 860 ? 12 : 16)
  .backgroundColor(message.role === 'user' ? '#F3F5F5' : message.role === 'reviewer' ? LILAC : '#EAF6F0')
  .borderRadius(12)
}

@Builder
function fileView(ui: Panel, source: boolean) {
  Column({ space: 13 }) {
    Row() {
      Text(source ? 'visitors.py' : 'proof.txt').fontFamily('monospace').fontColor('#B1EBD1').fontSize(14)
      Blank()
      Text(byteCount(source ? ui.screen().view.source : ui.screen().view.proof).toString() + ' B')
        .fontSize(12).fontColor('#BCD5D3')
    }.width('100%')
    Divider().color('#375352')
    Text(source ? ui.screen().view.source : ui.screen().view.proof)
      .fontSize(14).lineHeight(23).fontFamily('monospace').fontColor('#F5F8F5').width('100%')
      .copyOption(CopyOptions.InApp).textSelectable(TextSelectableMode.SELECTABLE_FOCUSABLE)
      .wordBreak(WordBreak.BREAK_ALL).enableDataDetector(false).draggable(false)
  }.alignItems(HorizontalAlign.Start).width('100%').padding(17).backgroundColor('#162E30').borderRadius(12)
}

@Builder
function resultBody(ui: Panel) {
  Scroll(ui.results) {
    Column({ space: 12 }) {
      if (ui.tab() === 0) {
        if (ui.screen().view.messages.length) {
          ForEach(ui.screen().view.messages, (item: Message) => {
            messageRow(ui, item)
          }, (_item: Message, index: number) => ui.messagesVersion().toString() + '-' + index.toString())
        } else if (ui.screen().view.phase === 'ready') {
          emptyResult(ui, '等待第一次执行', '点击「写入并测试」，这里会显示任务和工具反馈。')
        } else if (working(ui.screen().view.phase)) {
          emptyResult(ui, '正在等待工具返回', '保持窗口在前台，工作台会自动刷新。')
        } else {
          emptyResult(ui, '暂无消息', '本次服务未返回对话内容。')
        }
      } else if (ui.tab() === 1) {
        if (ui.screen().view.source.length) {
          fileView(ui, true)
        } else {
          emptyResult(ui, '暂无程序', '服务返回 visitors.py 后，可在这里查看源码。')
        }
      } else {
        if (ui.screen().view.proof.length) {
          fileView(ui, false)
        } else {
          emptyResult(ui, '暂无报告', '服务返回 proof.txt 后，可在这里核对回读结果。')
        }
      }
    }.width('100%').padding(ui.widthVp() < 860 ? 10 : 18)
    .onSizeChange(() => { ui.followChat(); })
  }
  .width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto).focusable(true)
  .onSizeChange(() => { ui.followChat(); })
}

@Builder
function outputPanel(ui: Panel) {
  Column() {
    taskStatus(ui)
    Row({ space: 4 }) {
      resultTab(ui, 0, '对话')
      resultTab(ui, 1, 'visitors.py')
      resultTab(ui, 2, 'proof.txt')
    }.width('100%').padding({ left: 10, right: 10, bottom: ui.widthVp() < 860 ? 7 : 11 })
    Divider().color(LINE)
    resultBody(ui)
    Divider().color(LINE)
    Row() {
      Text(ui.widthVp() < 460 ? '证书已验证 · 模拟模型 · 真实工具' : '模拟模型  ·  真实工具')
        .fontColor(TEAL).fontSize(12)
      Blank()
      if (ui.widthVp() >= 600) {
        Text('Ctrl + 1 / 2 / 3 切换  ·  PgUp / PgDn 翻页').fontColor(SLATE).fontSize(12)
      }
    }.height(ui.widthVp() < 860 ? 30 : 39).width('100%').padding({ left: 17, right: 17 })
  }.width('100%').height('100%').backgroundColor(Color.White)
  .border({ width: 1, color: LINE }).borderRadius(15).clip(true)
}

@Builder
export function desk(ui: Panel) {
  if (ui.widthVp() >= 860) {
    Row({ space: 18 }) {
      Scroll() {
        actionPanel(ui, true)
      }
      .width(ui.widthVp() > 1200 ? 335 : 300).height('100%').align(Alignment.Top).scrollBar(BarState.Auto)
      Column() {
        outputPanel(ui)
      }.layoutWeight(1).height('100%')
    }.width('100%').layoutWeight(1).padding(22).alignItems(VerticalAlign.Top)
  } else {
    Scroll() {
      Column({ space: 10 }) {
        actionPanel(ui, false)
        Column() {
          outputPanel(ui)
        }.width('100%').layoutWeight(1)
      }
      .width('100%').height(Math.max(420, ui.heightVp() - (ui.widthVp() < 500 ? 52 : 62)))
      .padding(10)
    }.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto)
  }
}

// Only the stable member index crosses a builder boundary. Read live state
// inside component callbacks so a poll updates existing rows and controls.
