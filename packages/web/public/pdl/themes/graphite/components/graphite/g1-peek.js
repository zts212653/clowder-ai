/* 石墨 · 新对话页中间：一句话，上沿后面躲着一只猫。
   新对话页的输入框停在页面底部（位置和宽度同对话页，见 g4-pages.css），中间留给一句话：「今天做点什么？」，
   选了项目就是「在 <项目> 里做点什么？」——句子里的项目名可以点，开的就是输入框里那个项目菜单，菜单出在名字下面。
   那句话的上沿是墙头，后面躲着一只猫：平时只露两个耳尖；指到这句话、点进输入框、或者输入框里有字，它探到眼睛的高度看你。
   - 眼睛：没点进输入框时跟着指针；点进去以后看光标打到了哪儿（量当前这一行的字宽）。
   - 小动作：躲着的时候偶尔抖一下右耳，探着头的时候偶尔眨一下眼。
   - 后端连不上（宿主在这一页放提示条的那个状态）：耳朵压平、颜色淡下去，不探头。
   - 「减少动态效果」（主题里的设置，或者跟随系统）：不跟、不抖、不眨；探头和缩回一步到位（过渡的时长取的是宿主的时长变量，那时是 0）。
   猫头是一条线画的轮廓（宽 72、线宽 1.8、圆角耳尖），拆成半边的十六个数，左右镜像拼成路径：抖耳朵、压耳朵只是换一组数，
   命令结构不变，形状可以过渡。猫只是画，读屏不念它（aria-hidden），也点不到。
   怎么放上去的：这一页的结构是默认主题声明的（问候语那一块是 .cafe-greet > h1.greet），石墨不改声明，在每次重画之后看一眼——
   猫不在就放进 .cafe-greet 的最前面，那句话不对就改成对的。宿主平时不重画这一块（它依赖的数据没变时整块留着），
   所以猫和它的状态一直在；真重画了（连上 / 断开、侧栏收起），猫会被拿掉、那句话会回到文案里的原样，这里在同一轮里补回来，
   补回来的猫按当时的状态直接摆好（data-now：这一下不走过渡），不重新探一次头。
   项目名取自输入框的视图模型（VM.chatComposer().proj），和输入框里那个项目按钮是同一个字段 */
'use strict';
(function () {
  /*            底宽  侧边两个控制点          耳根外       耳尖控制点    耳尖内       耳朵内坡控制   耳根内       头顶 */
  const HEAD   = [36,  36, 58,   34.5, 39,  32.2, 24.8,  31.2, 20.6,  27.6, 23.2,  20.8, 28.6,  14.5, 36.2,  33.2];
  const FLAT   = [0,   0, 2,     .3, 5,     1.6, 6.7,    2.2, 6.9,    1.9, 6.3,    .7, 5.2,     0, 2.3,      3];     /* 连不上：耳朵压平 */
  const TWITCH = [0,   0, 0,     .5, 1,     1.2, 2.4,    2, 2.6,      2.2, 2,      1.4, .9,     0, 0,        0];     /* 抖一下右耳 */
  const EYES = [-1, 1].map(function (k) { return '<rect x="' + (k * 16.5 - 1.6).toFixed(1) + '" y="52.9" width="3.2" height="6.2" rx="1.6"/>'; }).join('');
  function plus(s, d) { return s.map(function (v, i) { return v + d[i]; }); }
  function outline(L, R) {
    const pts = function (s, k) { return [1, 3, 5, 7, 9, 11, 13].map(function (i) { return (k * s[i]).toFixed(1) + ' ' + s[i + 1].toFixed(1); }); };
    const l = pts(L, -1), r = pts(R, 1);
    return 'M ' + -L[0] + ' 78 C ' + l[0] + ' ' + l[1] + ' ' + l[2] + ' Q ' + l[3] + ' ' + l[4] + ' Q ' + l[5] + ' ' + l[6] + ' Q 0 ' + ((L[15] + R[15]) / 2).toFixed(1) + ' ' + r[6] +
      ' Q ' + r[5] + ' ' + r[4] + ' Q ' + r[3] + ' ' + r[2] + ' C ' + r[1] + ' ' + r[0] + ' ' + R[0] + ' 78';
  }
  let cat = null, over = false, off = false, idle = 0, frame = 0, at = null, ruler = null;
  function still() { return document.documentElement.dataset.motion === 'reduce'; }
  /* 猫在不在场：在页面上，而且这一页没被别的页面盖住（切到对话以后，新对话页那一层还留在页面里） */
  function here() { return !!cat && cat.isConnected && !cat.closest('.layer-covered'); }
  function field() { const hero = cat && cat.closest('.vw-hero'); return hero ? hero.querySelector('textarea') : null; }
  function draw(twitch) { const s = off ? plus(HEAD, FLAT) : HEAD; cat.querySelector('.g-peek-head').setAttribute('d', outline(s, twitch ? plus(s, TWITCH) : s)); }
  /* 探不探头 = 指针在这句话（或猫）上 / 点进了输入框 / 输入框里有字；连不上时不探 */
  function sync() {
    if (!here()) return;
    const hero = cat.closest('.vw-hero'), ta = field(), was = off;
    off = !!(hero && hero.querySelector(':scope > .notice'));
    cat.classList.toggle('up', !off && (over || (!!ta && (document.activeElement === ta || !!ta.value.trim()))));
    cat.toggleAttribute('data-off', off);
    if (was !== off) draw(false);
    if (off) { cat.style.removeProperty('--lx'); cat.style.removeProperty('--ly'); }
  }
  function look(x, y) {
    const r = cat.getBoundingClientRect(), dx = x - (r.left + r.width / 2), dy = y - (r.bottom - 20), d = Math.hypot(dx, dy) || 1, k = Math.min(1, d / 170) * 4.4;
    cat.style.setProperty('--lx', ((dx / d) * k).toFixed(2));
    cat.style.setProperty('--ly', Math.max(-2.2, Math.min(3.8, (dy / d) * k * 0.85)).toFixed(2));
  }
  function caret() {
    const ta = field(); if (!ta || off || still()) return;
    const r = ta.getBoundingClientRect(), cs = getComputedStyle(ta), left = parseFloat(cs.paddingLeft) || 0, w = Math.max(1, r.width - left - (parseFloat(cs.paddingRight) || 0));
    ruler = ruler || document.createElement('canvas').getContext('2d');
    ruler.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    look(r.left + left + (ruler.measureText(ta.value.slice(0, ta.selectionStart).split('\n').pop()).width % w), r.top + (parseFloat(cs.paddingTop) || 0) + 10);
  }
  document.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch' || !here()) return;
    const now = !!e.target.closest && e.target.closest('.cafe-greet') === cat.parentElement;
    if (now !== over) { over = now; sync(); }
    if (off || still() || document.activeElement === field()) return;
    at = e;
    if (!frame) frame = requestAnimationFrame(function () { frame = 0; if (here() && at) look(at.clientX, at.clientY); });
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', function () { if (over) { over = false; sync(); } });
  document.addEventListener('focusin', function (e) { if (here() && e.target === field()) { sync(); caret(); } });
  document.addEventListener('focusout', function (e) { if (here() && e.target === field()) setTimeout(sync, 0); });
  ['input', 'keyup', 'click'].forEach(function (kind) {
    document.addEventListener(kind, function (e) { if (here() && e.target === field()) { if (kind === 'input') sync(); caret(); } }, true);
  });
  function fidget() {
    idle = 0;
    if (!cat || !cat.isConnected) return;   /* 猫不在页面上了：停下，下次放猫时再开始 */
    if (here() && !off && !still() && !document.hidden) {
      if (cat.classList.contains('up')) { cat.classList.add('blink'); setTimeout(function () { if (cat) cat.classList.remove('blink'); }, 120); }
      else { draw(true); setTimeout(function () { if (cat) draw(false); }, 240); }
    }
    idle = setTimeout(fidget, 3200 + Math.random() * 3800);
  }
  /* 那句话：没选项目用文案里的原句（home.greeting，石墨的文案包盖过）；选了项目换成带名字的那句，名字是一个按钮。
     按钮带上宿主动作的那几个属性（和输入框里的项目按钮一样），点击由宿主自己接；另给它一个 data-k，
     锚点名就和输入框里那个按钮分得开，不会挤掉它的名字。
     每次都按当时的文案比：石墨的文案包是后并进来的，换语言时这一块也不一定重画 */
  function say(greet) {
    const h1 = greet.querySelector(':scope > .greet'); if (!h1) return;
    let name = '';
    try { const proj = VM.chatComposer().proj; name = (proj && proj.home && proj.name) || ''; } catch (e) { name = ''; }
    const parts = name ? tc('graphite.home.inProject', '').split('') : [];
    if (parts.length !== 2) {
      const plain = tc('home.greeting');
      if (h1.hasAttribute('data-g-say') || h1.textContent !== plain) { h1.textContent = plain; h1.removeAttribute('data-g-say'); }
      return;
    }
    const key = parts[0] + '|' + name + '|' + parts[1];
    if (h1.getAttribute('data-g-say') === key) return;
    h1.innerHTML = h(parts[0]) + '<button type="button" class="g-say-pick" data-act="popOpen" data-pop="projPick" data-k="g-say-proj" data-arg-types="' + h('[["pop","string"]]') + '">' +
      h(name) + '</button>' + h(parts[1]);
    h1.setAttribute('data-g-say', key);
  }
  onRender(function () {
    const greet = document.querySelector('.g-shell [data-view="cafe.home"] .cafe-greet');
    if (!greet) { cat = null; return; }
    let el = greet.querySelector(':scope > .g-peek');
    const fresh = !el;
    if (!el) {
      el = document.createElement('div');
      el.className = 'g-peek'; el.setAttribute('aria-hidden', 'true'); el.setAttribute('data-now', '');
      el.innerHTML = '<svg viewBox="-48 0 96 72"><g class="g-peek-cat"><path class="g-peek-head"/><g class="g-peek-look"><g class="g-peek-eyes">' + EYES + '</g></g></g></svg>';
      greet.prepend(el);
      cat = el; off = false; draw(false);
      requestAnimationFrame(function () { requestAnimationFrame(function () { el.removeAttribute('data-now'); }); });
    }
    cat = el;
    if (!here()) return;   /* 这一页被盖着（人在某个对话里）：等回来那次重画再说 */
    say(greet); sync();
    if (fresh && document.activeElement === field()) caret();   /* 补回来的猫接着看光标那儿 */
    if (!idle) idle = setTimeout(fidget, 3200 + Math.random() * 3800);
  });
})();
