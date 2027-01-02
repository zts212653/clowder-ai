import { Panel, INK, SLATE, TEAL, PALE, PAPER, LINE, RUST, INDIGO, LILAC } from './Panel';

@Builder
function revokeButton(ui: Panel, locked: boolean) {
  Button('解除配对', { type: ButtonType.Normal }).id('revoke').width(locked ? '100%' : 86)
    .height(locked ? 44 : 34).borderRadius(locked ? 11 : 8).fontSize(locked ? 15 : 13)
    .fontColor(locked ? TEAL : RUST).backgroundColor(locked ? '#F0F5F3' : '#FFF3ED')
    .onClick(() => { ui.session.run('/revoke'); })
}

@Builder
export function refreshButton(ui: Panel) {
  Button(ui.widthVp() < 520 ? '刷新' : '刷新  F5', { type: ButtonType.Normal })
    .id('refresh').height(34).borderRadius(8).padding({ left: 10, right: 10 }).fontSize(13)
    .backgroundColor('#E8F2F0').fontColor(TEAL).enabled(!ui.screen().busy)
    .onClick(() => { ui.session.run('/desk'); })
    .keyboardShortcut(FunctionKey.F5, [], () => { ui.session.run('/desk'); })
}

@Builder
export function header(ui: Panel) {
  Row({ space: 10 }) {
    Image($r('app.media.icon')).width(34).height(34).borderRadius(10).draggable(false)
    Text('成员工作台').fontSize(ui.widthVp() < 480 ? 16 : 19).fontWeight(FontWeight.Bold).fontColor(INK)
    if (ui.widthVp() > 610) {
      Text('0.0.8').fontSize(12).fontColor(SLATE).fontFamily('monospace')
    }
    Blank()
    if (ui.widthVp() >= 460 || ui.screen().mode !== 'desk') {
      Row({ space: 7 }) {
        Circle({ width: 7, height: 7 }).fill(ui.screen().mode === 'desk' ? '#228568' : '#A16A37')
        Text(ui.screen().mode === 'desk' ? '证书与公钥已验证' : '未验证')
          .fontColor(ui.screen().mode === 'desk' ? TEAL : '#805022').fontSize(12)
      }
      .padding({ left: 12, right: 12, top: 7, bottom: 7 }).borderRadius(16)
      .backgroundColor(ui.screen().mode === 'desk' ? PALE : '#FFF2DC')
    }
    if (ui.screen().mode === 'desk') {
      revokeButton(ui, false)
    }
  }
  .width('100%').height(ui.widthVp() < 500 ? 52 : 62)
  .padding({ left: ui.widthVp() < 500 ? 14 : 26, right: ui.widthVp() < 500 ? 14 : 26 })
  .backgroundColor(Color.White).border({ width: { bottom: 1 }, color: LINE })
}

@Builder
function primary(ui: Panel, label: string, id: string, action: () => void) {
  Button(ui.screen().busy || (ui.choosing() ? '等待读取…' : label), { type: ButtonType.Normal })
    .id(id).width('100%').height(46)
    .fontSize(16).fontWeight(FontWeight.Medium).borderRadius(11)
    .backgroundColor(TEAL).fontColor(Color.White).enabled(!ui.screen().busy && !ui.choosing())
    .onClick(action)
}

@Builder
function secondary(ui: Panel, label: string, id: string, action: () => void) {
  Button(label, { type: ButtonType.Normal }).id(id).width('100%').height(44)
    .fontSize(15).fontWeight(FontWeight.Medium).borderRadius(11)
    .backgroundColor('#F0F5F3').fontColor(TEAL).enabled(!ui.screen().busy && !ui.choosing())
    .onClick(action)
}

@Builder
function intro(ui: Panel) {
  Column({ space: 18 }) {
    Text('本机离线实验').fontSize(14).fontWeight(FontWeight.Medium).fontColor('#A9E1C9').letterSpacing(2)
    Image($r('app.media.link_lab')).width('100%').aspectRatio(2.35).objectFit(ImageFit.Contain).draggable(false)
    Text('按话题与成员协作').fontSize(23).fontWeight(FontWeight.Bold).fontColor('#FFFFFF').lineHeight(33)
    Text('连接后可切换话题、检测成员或发送文字。启动器启用保存后，再次配对可接着聊。')
      .fontSize(15).lineHeight(25).fontColor('#C9E0DA')
    Row({ space: 8 }) {
      Text('16 种成员').fontSize(13).fontColor('#C5EAD9').padding({ left: 11, right: 11, top: 6, bottom: 6 })
        .backgroundColor('#2B5C55').borderRadius(7)
      Text('最多 6 个话题').fontSize(13).fontColor('#FFE7C9').padding({ left: 11, right: 11, top: 6, bottom: 6 })
        .backgroundColor('#425B4D').borderRadius(7)
    }
  }
  .alignItems(HorizontalAlign.Start).justifyContent(FlexAlign.Center)
  .width('43%').height('100%').padding(30).backgroundColor('#184944')
}

@Builder
export function hint(ui: Panel, text: string = '', warning: boolean = false) {
  Text(text || ui.fileNotice() || ui.screen().hint).width('100%').fontSize(14).lineHeight(21)
    .fontColor(warning || ui.fileNotice() || ui.screen().warning ? RUST : TEAL)
    .padding(12).backgroundColor(warning || ui.fileNotice() || ui.screen().warning ? '#FFF0E7' : PALE)
    .borderRadius(9)
}

@Builder
function pairing(ui: Panel) {
  Column({ space: 15 }) {
    if (ui.widthVp() < 820) {
      Text('本机离线实验    /    成员对话或固定任务').fontSize(13).fontColor(TEAL)
    }
    if (ui.screen().mode === 'gate') {
      Text('连接本机工作台').fontSize(26).fontWeight(FontWeight.Bold).fontColor(INK)
      Text('只使用你本人刚从离线启动器生成的 pc-pair.json。请勿打开他人发来的配对文件。')
        .fontSize(15).lineHeight(24).fontColor(SLATE)
      if (ui.fileNotice() || ui.screen().hint) {
        hint(ui)
      }
      primary(ui, '选择配对文件', 'pickFile', () => { ui.choose(false); })
      secondary(ui, '读取模拟器文件', 'sandboxFile', () => { ui.choose(true); })
      Text('文件 10 分钟内有效，仅限使用一次。读取后仍需点击确认才能连接。')
        .fontSize(13).lineHeight(20).fontColor(SLATE)
    } else if (ui.screen().mode === 'confirm') {
      Text('确认配对').fontSize(26).fontWeight(FontWeight.Bold).fontColor(INK)
      hint(ui, ui.simulator() ? '已读取模拟器文件，格式检查通过。' : '已读取所选文件，格式检查通过。', false)
      Text('请确认这是本人本次启动生成的文件。连接时会核对本机服务的证书和公钥，验证通过后才发送一次性票据。')
        .fontSize(15).lineHeight(24).fontColor(SLATE)
      primary(ui, '验证并连接', 'connect', () => { ui.session.connect(); })
      secondary(ui, '取消并重新选择', 'cancel', () => { ui.session.prepare(); })
    } else if (ui.screen().mode === 'locked') {
      Text(ui.screen().busy ? '正在验证连接' : '工作台已锁定').fontSize(26).fontWeight(FontWeight.Bold).fontColor(INK)
      if (ui.screen().hint) {
        hint(ui)
      }
      Text('内容已隐藏。重试只查询原会话，不会重发消息或任务。')
        .fontSize(15).lineHeight(24).fontColor(SLATE)
      primary(ui, '重试连接', 'retry', () => { ui.session.run('/desk'); })
      revokeButton(ui, true)
    } else {
      Text(ui.screen().busy ? '正在解除配对' : '解除结果待确认').fontSize(26).fontWeight(FontWeight.Bold).fontColor(INK)
      if (ui.screen().hint) {
        hint(ui)
      }
      Text('如果仅退出本机，请同时关闭本次离线启动器，确保原会话无法继续使用。')
        .fontSize(15).lineHeight(24).fontColor(SLATE)
      primary(ui, '重试解除', 'retryRevoke', () => { ui.session.run('/revoke'); })
      secondary(ui, '仅退出本机', 'discard', () => { ui.session.discard(); })
    }
    Divider().color(LINE)
    Text('仅限本机   ·   127.0.0.1:31443   ·   HTTPS').fontSize(12).fontColor(SLATE)
  }
  .width('100%').alignItems(HorizontalAlign.Start).justifyContent(FlexAlign.Center)
  .padding(ui.widthVp() < 520 ? 20 : 34).backgroundColor(Color.White)
}

@Builder
export function gate(ui: Panel) {
  Scroll() {
    Column() {
      if (ui.widthVp() >= 820) {
        Row() {
          intro(ui)
          Column() {
            pairing(ui)
          }.layoutWeight(1)
        }
        .width('100%').constraintSize({ maxWidth: 940 }).height(524)
        .backgroundColor(Color.White).borderRadius(22).clip(true)
        .shadow({ radius: 30, offsetY: 10, color: '#0C153B34' })
      } else {
        Column() {
          pairing(ui)
        }.width('100%').constraintSize({ maxWidth: 500 }).borderRadius(18).clip(true)
      }
    }
    .width('100%').constraintSize({ minHeight: Math.max(0, ui.heightVp() - 62) })
    .padding(ui.widthVp() < 520 ? 14 : 26).justifyContent(FlexAlign.Center)
  }.layoutWeight(1).width('100%').scrollBar(BarState.Auto)
}

@Builder
export function emptyResult(ui: Panel, title: string, note: string) {
  Column({ space: 11 }) {
    Text(ui.tab() === 0 ? '>_' : ui.tab() === 1 ? 'py' : 'txt')
      .fontFamily('monospace').fontSize(21).fontWeight(FontWeight.Bold).fontColor(TEAL)
      .width(60).height(52).textAlign(TextAlign.Center).backgroundColor(PALE).borderRadius(14)
    Text(title).fontSize(17).fontWeight(FontWeight.Medium).fontColor(INK).textAlign(TextAlign.Center)
    Text(note).fontSize(14).lineHeight(22).fontColor(SLATE).textAlign(TextAlign.Center)
  }
  .justifyContent(FlexAlign.Center).width('100%').padding({ left: 15, right: 15, top: 27, bottom: 27 })
}
