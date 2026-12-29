import { Download, RotateCcw, Smile, Volume2, VolumeX, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CAT_EMOTES, ICED_COFFEE_EMOTE_ID } from "../lib/catEmotes";
import { downloadBlobFile } from "../lib/desktopDownload";
import { activateDialogFocusTrap } from "../lib/dialogFocus";
import { useI18n } from "../lib/i18n";
import {
  getEasterEggAudioContext,
  primeEasterEggAudioContext,
  unlockIcedAmericano,
} from "../lib/icedAmericanoEasterEgg";
import { openExternalLink } from "../lib/openRouter";
import { toast } from "../lib/toast";
import {
  IceMachineGroup,
  IcedCatGroup,
  KEHAO_GITHUB_REPO,
  ReceiptSvg,
  renderSvgElementToPngBlob,
  type ReceiptCopy,
} from "./icedAmericanoArt";
import "./IcedAmericanoEasterEgg.css";

interface IcedAmericanoEasterEggProps {
  session: number;
  onClose: () => void;
}

type StagePhase = "making" | "done";

const ICE_CUBES: ReadonlyArray<readonly [x: number, y: number, deg: number]> = [
  [202, 203, 16],
  [226, 183, 12],
  [178, 181, -15],
];

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function playChime(
  soundEnabled: boolean,
  freq: number,
  volume: number,
  duration: number,
  delay = 0,
  end = freq,
): void {
  if (!soundEnabled) return;
  const ac = getEasterEggAudioContext();
  if (!ac || ac.state === "closed") return;
  if (ac.state === "suspended") {
    void ac.resume().catch(() => {});
  }
  try {
    const start = ac.currentTime + delay;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.frequency.setValueAtTime(freq, start);
    osc.frequency.exponentialRampToValueAtTime(end, start + duration);
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(volume, start + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    osc.connect(gain);
    gain.connect(ac.destination);
    osc.start(start);
    osc.stop(start + duration + 0.01);
  } catch {
    // ignore Web Audio autoplay / hardware errors
  }
}

function playIceClink(soundEnabled: boolean, index: number): void {
  const baseFreq = [1295, 1475, 1650][index] ?? 1475;
  playChime(soundEnabled, 270, 0.027, 0.095, 0, 162);
  for (const [mult, vol, dur] of [
    [1, 0.039, 0.24],
    [1.52, 0.022, 0.12],
    [2.42, 0.013, 0.08],
    [3.06, 0.007, 0.045],
  ] as const) {
    playChime(soundEnabled, baseFreq * mult, vol, dur);
  }
  playChime(soundEnabled, baseFreq * 1.11, 0.018, 0.19, 0.058);
}

async function runIceDroppingAnimation(
  stage: HTMLDivElement,
  soundRef: React.RefObject<boolean>,
  isCancelled: () => boolean,
  wait: (ms: number) => Promise<void>,
  track: (anim: Animation | undefined) => Animation | undefined,
): Promise<void> {
  const part = (selector: string) => stage.querySelector<SVGElement>(selector);
  const animateEl = (
    el: Element | null,
    frames: Keyframe[],
    duration: number,
    delay = 0,
    easing = "ease-out",
  ) => {
    if (!el || typeof el.animate !== "function") return undefined;
    return track(el.animate(frames, { duration, delay, easing, fill: "both" }));
  };
  const lift = (v: number): Keyframe => ({ transform: `translateY(${v}px)` });

  animateEl(
    stage,
    [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }],
    210,
  );
  animateEl(
    part("[data-anim='dropper']"),
    [lift(-310), lift(6), lift(0)],
    440,
    0,
    "cubic-bezier(.17,.85,.38,1)",
  );
  animateEl(part("[data-anim='watch']"), [{ opacity: 1 }, { opacity: 0 }], 80, 1670);
  animateEl(part("[data-anim='happy']"), [{ opacity: 0 }, { opacity: 1 }], 80, 1670);
  animateEl(part("[data-anim='straw']"), [{ opacity: 0 }, { opacity: 1 }], 80, 1560);

  const loveEl = part("[data-anim='love']");
  if (loveEl) {
    loveEl.style.transformBox = "fill-box";
    loveEl.style.transformOrigin = "bottom left";
    animateEl(
      loveEl,
      [{ transform: "scale(0)" }, { transform: "scale(1.18)" }, { transform: "scale(1)" }],
      360,
      1930,
    );
  }

  for (let i = 0; i < ICE_CUBES.length; i += 1) {
    const [x, y, deg] = ICE_CUBES[i];
    const rad = (deg * Math.PI) / 180;
    const dx = 236 - x;
    const dy = 9 - y;
    const delta = (xx: number, yy: number, rot: number) => ({
      transform: `translate(${xx * Math.cos(rad) + yy * Math.sin(rad)}px,${yy * Math.cos(rad) - xx * Math.sin(rad)}px) rotate(${rot}deg)`,
    });
    animateEl(
      part(`.ia-ice-${i}`),
      [
        { ...delta(dx, dy, -68), offset: 0, easing: "cubic-bezier(.39,0,.77,.48)" },
        { ...delta(dx * 0.94, dy * 0.39, -29), offset: 0.44, easing: "ease-in" },
        { ...delta(0, 0, 0), offset: 0.72, easing: "ease-out" },
        { ...delta(1, -9, 12), offset: 0.86, easing: "ease-in" },
        delta(0, 0, 0),
      ],
      440,
      455 + i * 306,
      "linear",
    );
  }

  await wait(773);
  if (isCancelled()) return;
  const glassEl = part("[data-anim='glass']");
  for (let i = 0; i < 3; i += 1) {
    playIceClink(soundRef.current, i);
    animateEl(glassEl, [lift(0), lift(5), lift(0)], 155);
    await wait(306);
    if (isCancelled()) return;
  }

  animateEl(part("[data-anim='dropper']"), [lift(0), lift(-370)], 325, 0, "ease-in");
  playChime(soundRef.current, 310, 0.018, 0.21, 0, 550);
  animateEl(glassEl, [lift(0), lift(-5), lift(-3), lift(0)], 460);

  await wait(420);
  if (isCancelled()) return;
  playChime(soundRef.current, 939, 0.023, 0.24);
  playChime(soundRef.current, 1408, 0.018, 0.29, 0.09);

  await wait(750);
  if (isCancelled()) return;
  const outAnim = animateEl(
    stage,
    [
      { opacity: 1, transform: "scale(1)" },
      { opacity: 0, transform: "scale(.94) translateY(12px)" },
    ],
    190,
    0,
    "ease-in",
  );
  if (outAnim) {
    await outAnim.finished.catch(() => {});
  }
}

function useReceiptCopy(): ReceiptCopy {
  const { L, isEn } = useI18n();
  return useMemo(
    () => ({
      stampLabel: L("永久免单", "FREE ∞"),
      orderLabel: L("取餐号", "ORDER"),
      drinkName: L("柯昊冰美式", "Kehao Iced Americano"),
      extraIceLabel: L("加冰", "Extra Ice"),
      sponsorPrefix: L("本店制冰设备由 ", "Ice machine proudly sponsored by "),
      sponsorSuffix: L(" 独家赞助", ""),
      thanksLine1: L("谢谢柯昊，让这间猫咖变得更好。", "Thank you, Kehao, for making Clowder better."),
      thanksLine2: L("以后来喝咖啡，永远免单。", "Coffee is on the house, forever."),
      signature: L("—— 政东和猫咖的猫猫们", "— Zhengdong & the Clowder cats"),
      backSubtitle: L("加冰记录", "ICE LOG · 8 MERGED PRS"),
      backClosing1: L("你修好的这些小事，", "Every small fix you crafted"),
      backClosing2: L("我们每天都在用。", "brightens our day, every day."),
      prLines: [
        { pr: 2699, label: L("上传前就能知道附件是否过大", "Checks attachment size before upload") },
        { pr: 2700, label: L("手机上按回车，可以安心换行", "Enter inserts a newline on mobile") },
        { pr: 2709, label: L("手机群聊里，照片又能点开看了", "Restored mobile group photo preview") },
        { pr: 2711, label: L("手机上点完 @ 提示，能接着打字", "Keeps focus after tapping @ mentions") },
        { pr: 2724, label: L("设置齿轮不再藏到任务栏下面", "Keeps settings gear clear of taskbar") },
        { pr: 2731, label: L("下次打开猫咖，窗口还在老地方", "Remembers window bounds across launches") },
        { pr: 2739, label: L("逛广场时，不再给自己推荐自己", "Excludes your own card in plaza feed") },
        { pr: 2906, label: L("初次打开等得太久，可以重试", "Lets slow cold loads retry cleanly") },
      ],
      isEn,
    }),
    [L, isEn],
  );
}

function IcedAmericanoReceiptView({
  reverse,
  newlyUnlocked,
  soundRef,
  stickerSvgRef,
  onToggleFlip,
  onReplay,
}: {
  reverse: boolean;
  newlyUnlocked: boolean;
  soundRef: React.RefObject<boolean>;
  stickerSvgRef: React.RefObject<SVGSVGElement | null>;
  onToggleFlip: () => void;
  onReplay: () => void;
}) {
  const { L, isEn } = useI18n();
  const receiptCopy = useReceiptCopy();
  const ticketWrapRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const receiptSvgRef = useRef<SVGSVGElement>(null);
  const icedEmote = useMemo(() => CAT_EMOTES.find((e) => e.id === ICED_COFFEE_EMOTE_ID), []);

  useEffect(() => {
    if (prefersReducedMotion()) return;
    const ticket = ticketWrapRef.current;
    const nav = navRef.current;
    const anims: Animation[] = [];
    if (ticket && typeof ticket.animate === "function") {
      anims.push(
        ticket.animate(
          [
            { opacity: 0, clipPath: "inset(0 0 95%)", transform: "translateY(-15px)" },
            { opacity: 1, offset: 0.2 },
            { clipPath: "inset(0 0 0)", transform: "rotate(-1.25deg)" },
          ],
          { duration: 595, easing: "cubic-bezier(.18,.55,.12,1)" },
        ),
      );
    }
    if (nav && typeof nav.animate === "function") {
      anims.push(
        nav.animate(
          [{ opacity: 0, transform: "translateY(7px)" }, { opacity: 1, transform: "none" }],
          { duration: 210, delay: 390, fill: "backwards" },
        ),
      );
    }
    for (let i = 0; i < 8; i += 1) {
      playChime(soundRef.current, 170 + (i % 3) * 24, 0.013, 0.057, i * 0.038, 110);
    }
    return () => {
      for (const a of anims) a.cancel();
    };
  }, [soundRef]);

  const handleFlip = () => {
    onToggleFlip();
    playChime(soundRef.current, 240, 0.016, 0.08, 0, 150);
    if (!prefersReducedMotion() && ticketWrapRef.current?.animate) {
      ticketWrapRef.current.animate(
        [
          { transform: "perspective(750px) rotateY(66deg) rotate(-1.25deg)" },
          { transform: "perspective(750px) rotateY(0deg) rotate(-1.25deg)" },
        ],
        { duration: 240, easing: "ease-out" },
      );
    }
  };

  const handleSaveReceipt = async () => {
    const svg = receiptSvgRef.current;
    if (!svg) return;
    try {
      const blob = await renderSvgElementToPngBlob(svg, 1056, 1524);
      await downloadBlobFile(blob, reverse ? "IceMachine-PR.png" : "Clowder-Coffee-2709.png");
    } catch {
      toast.error(L("保存小票失败，请重试", "Failed to save receipt PNG"));
    }
  };

  const handleSaveSticker = async () => {
    const svg = stickerSvgRef.current;
    if (!svg) return;
    try {
      const blob = await renderSvgElementToPngBlob(svg, 592, 592);
      await downloadBlobFile(blob, isEn ? "clowder-iced-americano.png" : "冰美式.png");
    } catch {
      toast.error(L("保存表情失败，请重试", "Failed to save emote PNG"));
    }
  };

  return (
    <div className="ia-done-shell">
      {newlyUnlocked && (
        <div className="ia-unlock-pill" role="status">
          {icedEmote && <img src={icedEmote.url} alt={icedEmote.code} className="ia-unlock-img" />}
          <span>
            {L(
              "已永久解锁隐藏表情 [冰美式]，可在小猫表情里使用",
              "Secret emote [冰美式] unlocked in Clowder Cats",
            )}
          </span>
        </div>
      )}

      <div
        ref={ticketWrapRef}
        className="ia-ticket-wrap"
        role="button"
        tabIndex={0}
        title={
          reverse
            ? L("点击翻回小票正面", "Flip to receipt front")
            : L("点击翻看小票背面", "Flip to see PR ice log")
        }
        aria-label={
          reverse
            ? L("翻回小票正面", "Flip to receipt front")
            : L("翻到小票背面", "Flip to receipt back")
        }
        onClick={handleFlip}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleFlip();
          }
        }}
      >
        <ReceiptSvg
          svgRef={receiptSvgRef}
          reverse={reverse}
          copy={receiptCopy}
          onOpenPr={(pr) => void openExternalLink(`${KEHAO_GITHUB_REPO}/pull/${pr}`)}
        />
      </div>

      <p className="ia-flip-hint">
        {reverse
          ? L(
              "点击任意 PR 号直达 GitHub · 点击票面翻回正面",
              "Click any PR number to open on GitHub · Click receipt to flip back",
            )
          : L(
              "点击小票翻面，背面藏着 8 个加冰 PR",
              "Click the receipt to flip for the 8 PR ice log",
            )}
      </p>

      <nav ref={navRef} className="ia-actions" aria-label={L("小票操作", "Receipt actions")}>
        <button type="button" className="ia-btn is-primary" onClick={() => void handleSaveReceipt()}>
          <Download size={15} />
          <span>{L("保存小票", "Save receipt")}</span>
        </button>
        <button
          type="button"
          className="ia-btn"
          title={L("保存透明背景的冰美式猫猫表情", "Save transparent iced americano cat emote")}
          onClick={() => void handleSaveSticker()}
        >
          <Smile size={15} />
          <span>{L("存表情", "Save emote")}</span>
        </button>
        <button type="button" className="ia-btn" onClick={onReplay}>
          <RotateCcw size={14} />
          <span>{L("再来一杯", "Pour again")}</span>
        </button>
      </nav>
    </div>
  );
}

export function IcedAmericanoEasterEgg({ session, onClose }: IcedAmericanoEasterEggProps) {
  const { L } = useI18n();
  const [phase, setPhase] = useState<StagePhase>(() =>
    prefersReducedMotion() ? "done" : "making",
  );
  const [reverse, setReverse] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [newlyUnlocked, setNewlyUnlocked] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);

  const soundRef = useRef(soundEnabled);
  soundRef.current = soundEnabled;
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const stickerSvgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    const releaseTrap = dialog ? activateDialogFocusTrap(dialog) : undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      releaseTrap?.();
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  const finishServe = useCallback(() => {
    if (unlockIcedAmericano()) setNewlyUnlocked(true);
    setReverse(false);
    setPhase("done");
  }, []);

  useEffect(() => {
    if (prefersReducedMotion()) {
      finishServe();
      playIceClink(soundRef.current, 2);
      return;
    }

    setPhase("making");
    setReverse(false);

    let cancelled = false;
    const timers: number[] = [];
    const animations: Animation[] = [];
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        timers.push(window.setTimeout(resolve, ms));
      });
    const track = (anim: Animation | undefined) => {
      if (anim) animations.push(anim);
      return anim;
    };

    const run = async () => {
      await wait(16);
      if (cancelled) return;
      const stage = stageRef.current;
      if (stage) {
        await runIceDroppingAnimation(stage, soundRef, () => cancelled, wait, track);
      }
      if (!cancelled) finishServe();
    };
    void run();

    return () => {
      cancelled = true;
      for (const id of timers) window.clearTimeout(id);
      for (const anim of animations) anim.cancel();
    };
  }, [session, replayNonce, finishServe]);

  const handleToggleSound = () => {
    setSoundEnabled((prev) => {
      const next = !prev;
      if (next) {
        primeEasterEggAudioContext();
        playChime(true, 840, 0.025, 0.1);
      }
      return next;
    });
  };

  const handleReplay = () => {
    primeEasterEggAudioContext();
    setReplayNonce((n) => n + 1);
  };

  return (
    <div
      className="ia-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="ia-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={L("柯昊的冰美式彩蛋", "Kehao's Iced Americano Easter Egg")}
      >
        <div className="ia-top-controls">
          <button
            type="button"
            className="ia-icon-btn"
            aria-pressed={soundEnabled}
            title={soundEnabled ? L("静音", "Mute sound") : L("开启音效", "Enable sound")}
            aria-label={soundEnabled ? L("静音", "Mute sound") : L("开启音效", "Enable sound")}
            onClick={handleToggleSound}
          >
            {soundEnabled ? <Volume2 size={17} /> : <VolumeX size={17} />}
          </button>
          <button
            type="button"
            className="ia-icon-btn"
            title={L("关闭 (Esc)", "Close (Esc)")}
            aria-label={L("关闭", "Close")}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </div>

        {phase === "making" ? (
          <div className="ia-stage-card">
            <div ref={stageRef} className="ia-making-stage" aria-live="polite">
              <svg viewBox="0 0 330 380" className="ia-making-svg" aria-hidden="true">
                <ellipse cx="157" cy="358" rx="122" ry="12" fill="#8e6432" opacity=".12" />
                <g transform="translate(7 77)">
                  <IcedCatGroup animated />
                </g>
                <g data-anim="dropper">
                  <IceMachineGroup />
                </g>
              </svg>
            </div>
            <p className="ia-making-caption">
              {L("IceMachine 正在给小猫加冰…", "IceMachine is dropping fresh ice…")}
            </p>
          </div>
        ) : (
          <IcedAmericanoReceiptView
            reverse={reverse}
            newlyUnlocked={newlyUnlocked}
            soundRef={soundRef}
            stickerSvgRef={stickerSvgRef}
            onToggleFlip={() => setReverse((prev) => !prev)}
            onReplay={handleReplay}
          />
        )}

        <svg
          ref={stickerSvgRef}
          className="ia-export-only"
          aria-hidden="true"
          viewBox="-6 8 296 296"
        >
          <IcedCatGroup />
        </svg>
      </div>
    </div>
  );
}
