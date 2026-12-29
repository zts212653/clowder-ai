import type { MouseEvent } from "react";
import { KEHAO_PR_NUMBERS, buildPrBarcode } from "../lib/icedAmericanoEasterEgg";

export const KEHAO_GITHUB_REPO = "https://github.com/zts212653/clowder-ai";
export const KEHAO_ORDER_NUMBER = 2709;

export interface KehaoPrLine {
  readonly pr: number;
  readonly label: string;
}

const PR_BARCODE = buildPrBarcode(KEHAO_PR_NUMBERS);
const RECEIPT_EDGE_PATH = `M0 1l${"4 4 4 -4 ".repeat(44)}V507l${"-4 -4 -4 4 ".repeat(44)}Z`;

export const ICE_CUBES: ReadonlyArray<readonly [x: number, y: number, deg: number]> = [
  [202, 203, 16],
  [226, 183, 12],
  [178, 181, -15],
];

function IceCubeSvg({
  x,
  y,
  rotate,
  cubeClass,
}: {
  x: number;
  y: number;
  rotate: number;
  cubeClass?: string;
}) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate})`}>
      <g className={cubeClass} strokeWidth="2.5" stroke="#608a91" strokeLinejoin="round">
        <rect x="-14" y="-14" width="28" height="28" rx="6" fill="#bcdee4" />
        <path
          d="M-9 5V-6q0-3 3-3H6"
          stroke="#f8ffff"
          strokeWidth="4"
          fill="none"
          strokeLinecap="round"
        />
        <path
          d="M10 -1V7Q10 10 6 10H0"
          stroke="#81b7bd"
          fill="none"
          strokeLinecap="round"
        />
      </g>
    </g>
  );
}

export function IcedCatGroup({ animated = false }: { animated?: boolean }) {
  return (
    <g
      stroke="#63402e"
      strokeWidth="5"
      strokeLinecap="round"
      strokeLinejoin="round"
      fill="#efb576"
    >
      <path d="M83 179Q35 201 45 260C49 282 175 278 186 257Q202 205 159 180Z" />
      <path fill="#fff3d9" stroke="none" d="M69 266Q57 224 103 207T164 265Q122 277 69 266" />
      <path d="M25 104Q20 68 30 39Q34 29 48 34Q66 40 84 57Q124 49 151 58Q172 37 195 32Q204 31 207 43Q215 79 206 105Q215 118 217 136L224 135L216 147L222 151Q207 198 145 204Q86 216 44 190Q26 181 14 155L20 152L11 139L17 138Q17 119 25 104Z" />
      <g fill="#f19686" strokeWidth="3">
        <path d="M38 91Q33 67 40 48Q59 55 71 69Q52 76 38 91Z" />
        <path d="M166 68Q184 50 195 48Q200 67 194 90Q184 75 166 68Z" />
      </g>
      <g stroke="none" fill="#ca804e">
        <path d="M82 60Q92 80 100 80Q106 77 97 56ZM107 56Q110 85 118 85Q124 85 127 56ZM139 58Q130 79 135 81Q143 82 153 60Z" />
        <path d="M24 112Q56 120 46 125Q42 128 20 125ZM19 134Q56 139 42 144L23 147ZM208 116Q178 119 185 126Q192 128 211 125ZM213 135Q174 139 191 145L213 146Z" />
      </g>
      <path
        fill="#fff3da"
        stroke="none"
        d="M24 155Q31 132 66 136Q95 132 105 106Q116 83 126 106Q139 135 167 136Q200 132 214 154Q199 198 142 202Q61 215 31 172Z"
      />
      <g stroke="none" fill="#f49e90" opacity=".82">
        <ellipse cx="54" cy="151" rx="17" ry="9" />
        <ellipse cx="174" cy="151" rx="17" ry="9" />
      </g>
      <g fill="none" stroke="#54372b" strokeWidth="7">
        <path
          data-anim={animated ? "happy" : undefined}
          d="M56 128Q70 111 85 128M145 128Q159 111 174 128"
        />
      </g>
      {animated && (
        <g data-anim="watch" style={{ opacity: 0 }} stroke="none" fill="#533325">
          <ellipse cx="74" cy="127" rx="7" ry="10" />
          <ellipse cx="163" cy="127" rx="7" ry="10" />
          <circle fill="white" cx="76" cy="123" r="2.5" />
          <circle fill="white" cx="165" cy="123" r="2.5" />
        </g>
      )}
      <path
        fill="#bc715b"
        strokeWidth="3.4"
        d="M108 142Q115 138 122 142Q123 146 115 150Q107 146 108 142Z"
      />
      <path
        strokeWidth="4"
        fill="none"
        d="M115 150C114 161 101 163 98 156M115 150C116 161 129 163 132 156"
      />
      <path
        strokeWidth="3.2"
        fill="none"
        d="M4 137L32 144M5 163L33 159M199 144L226 137M200 158L226 164"
      />
      <g data-anim={animated ? "glass" : undefined}>
        <path
          d="M148 177L161 267Q162 280 202 280T245 267L257 177Q203 162 148 177Z"
          fill="#e8f7f5"
        />
        <path
          stroke="none"
          fill="#a1542d"
          d="M155 192Q203 185 251 192L241 263Q240 274 201 274T165 262Z"
        />
        <path
          stroke="none"
          fill="#75391f"
          d="M156 198Q206 205 250 198L244 240Q195 257 162 234Z"
        />
        <path
          fill="#d88c47"
          stroke="#945330"
          strokeWidth="3"
          d="M153 191Q206 176 252 191Q231 208 154 196Z"
        />
        {ICE_CUBES.map(([x, y, rotate], i) => (
          <IceCubeSvg key={i} x={x} y={y} rotate={rotate} cubeClass={animated ? `ia-ice-${i}` : undefined} />
        ))}
        <path
          stroke="#7b4a2b"
          strokeWidth="2"
          fill="#b56835"
          fillOpacity=".40"
          d="M154 191Q200 200 252 191L249 215Q195 229 158 216Z"
        />
        <path
          fill="none"
          stroke="#63402e"
          strokeWidth="4.2"
          d="M147 175L160 182Q203 190 257 177"
        />
        <path
          stroke="none"
          fill="#fff3d9"
          d="M196 237c2-6 12-8 15-1 2 5 8 6 7 12-2 6-9 2-14 2s-12 4-14-2c-2-5 3-7 6-11Z"
        />
        <g stroke="none" fill="#fff3d9">
          <ellipse cx="188" cy="233" rx="3.7" ry="5" />
          <ellipse cx="197" cy="226" rx="3.8" ry="5" />
          <ellipse cx="209" cy="226" rx="3.8" ry="5" />
          <ellipse cx="218" cy="232" rx="3.6" ry="5" />
        </g>
        <path
          stroke="#fff8df"
          strokeWidth="4"
          fill="none"
          d="M165 199L169 221M175 257L176 263M245 199L244 205"
        />
        <path
          fill="#fff2d8"
          d="M53 238C41 240 39 263 61 268Q97 279 151 259C184 250 164 209 138 222L104 234"
        />
        <path
          d="M148 224Q157 229 155 235M156 241Q159 249 154 254"
          fill="none"
          strokeWidth="3"
        />
        <path
          fill="#fff2d8"
          d="M249 219C232 220 229 251 247 257Q265 264 272 246Q279 221 261 219Z"
        />
        <path d="M242 230L251 232M240 242L250 244" fill="none" strokeWidth="3" />
        <g data-anim={animated ? "straw" : undefined} fill="none">
          <path d="M117 162L145 162L179 191" strokeWidth="12" />
          <path d="M117 162L145 162L179 191" stroke="#7fbdac" strokeWidth="6" />
        </g>
      </g>
      <g data-anim={animated ? "love" : undefined}>
        <path
          d="M245 111C238 99 219 89 223 75C226 64 241 65 245 74C251 59 270 62 270 76Q268 93 245 111Z"
          fill="#ed886c"
          strokeWidth="4"
        />
        <path d="M233 75L231 79" stroke="#fff0e2" strokeWidth="4" />
        <path
          stroke="#c78b41"
          strokeWidth="3"
          fill="#fcd274"
          d="M270 115Q271 128 283 130Q271 132 270 144Q268 132 257 130Q268 128 270 115Z"
        />
      </g>
    </g>
  );
}

export function IceMachineGroup() {
  return (
    <g transform="translate(159 2)" stroke="#574131" strokeWidth="4" strokeLinejoin="round">
      <rect x="48" y="55" width="73" height="32" rx="9" fill="#9ab8b0" />
      <rect x="0" y="0" width="168" height="72" rx="19" fill="#8ab6a6" />
      <rect x="0" y="0" width="168" height="62" rx="18" fill="#cce4d9" />
      <rect x="13" y="13" width="113" height="35" rx="9" fill="#fff5d9" strokeWidth="2.5" />
      <text
        x="69"
        y="36"
        textAnchor="middle"
        fontFamily="Georgia,serif"
        fontWeight="bold"
        fontSize="17"
        fill="#584030"
        stroke="none"
      >
        IceMachine
      </text>
      <circle cx="145" cy="30" r="7" fill="#ffb354" strokeWidth="3" />
      <rect x="59" y="78" width="51" height="10" rx="5" fill="#4c423d" strokeWidth="2" />
    </g>
  );
}

export interface ReceiptCopy {
  stampLabel: string;
  orderLabel: string;
  drinkName: string;
  extraIceLabel: string;
  sponsorPrefix: string;
  sponsorSuffix: string;
  thanksLine1: string;
  thanksLine2: string;
  signature: string;
  backSubtitle: string;
  backClosing1: string;
  backClosing2: string;
  prLines: readonly KehaoPrLine[];
  isEn: boolean;
}

export function ReceiptSvg({
  svgRef,
  reverse,
  copy,
  onOpenPr,
}: {
  svgRef: React.RefObject<SVGSVGElement | null>;
  reverse: boolean;
  copy: ReceiptCopy;
  onOpenPr: (pr: number) => void;
}) {
  const handlePrClick = (e: MouseEvent, pr: number) => {
    e.stopPropagation();
    e.preventDefault();
    onOpenPr(pr);
  };

  return (
    <svg ref={svgRef} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 352 508">
      <path d={RECEIPT_EDGE_PATH} fill="#fffef9" />
      <g
        fontFamily="-apple-system,BlinkMacSystemFont,'Segoe UI','Noto Sans SC','PingFang SC',sans-serif"
        textAnchor="middle"
        fill="#483426"
      >
        {reverse ? (
          <>
            <text
              x="176"
              y="52"
              fontWeight="bold"
              fontFamily="Georgia,serif"
              fontSize="24"
              fill="#345849"
            >
              IceMachine
            </text>
            <text x="176" y="82" fontSize="15" letterSpacing={copy.isEn ? "1.5" : "4"}>
              {copy.backSubtitle}
            </text>
            <path d="M24 103H328M24 382H328" stroke="#a99982" strokeDasharray="4 4" />
            <g textAnchor="start">
              {copy.prLines.map((item, idx) => {
                const url = `${KEHAO_GITHUB_REPO}/pull/${item.pr}`;
                return (
                  <g key={item.pr} transform={`translate(0 ${134 + idx * 32})`}>
                    <g transform="translate(32 -5) scale(.43)">
                      <IceCubeSvg x={0} y={0} rotate={idx % 2 ? 14 : -14} />
                    </g>
                    <a
                      href={url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ia-pr-link"
                      onClick={(e) => handlePrClick(e, item.pr)}
                    >
                      <text
                        x="49"
                        fontWeight="bold"
                        fill="#356052"
                        fontFamily="Menlo,monospace"
                        fontSize="13.5"
                      >
                        #{item.pr}
                      </text>
                    </a>
                    <text x="108" fontSize={copy.isEn ? "11.5" : "13"}>
                      {item.label}
                    </text>
                  </g>
                );
              })}
            </g>
            <g
              fontSize={copy.isEn ? "15.5" : "18"}
              fill="#345849"
              fontFamily="Songti SC,STSong,Georgia,serif"
              fontWeight="bold"
            >
              <text x="176" y="420">
                {copy.backClosing1}
              </text>
              <text x="176" y="448">
                {copy.backClosing2}
              </text>
            </g>
            <path d="M176 485C151 470 174 463 176 474C183 462 199 472 176 485" fill="#c76548" />
          </>
        ) : (
          <>
            <g transform="translate(125 3) scale(.365)">
              <IcedCatGroup />
            </g>
            <g transform="translate(277 61) rotate(-14)" stroke="#bc583c" fill="#bc583c" opacity=".93">
              <circle r="36" strokeWidth="1.8" fill="none" />
              <circle r="32" strokeWidth=".8" fill="none" />
              <g stroke="none">
                <ellipse cx="-10" cy="-16" rx="2.5" ry="3.4" transform="rotate(-14 -10 -16)" />
                <ellipse cx="-4" cy="-20" rx="2.5" ry="3.5" />
                <ellipse cx="4" cy="-20" rx="2.5" ry="3.5" />
                <ellipse cx="10" cy="-16" rx="2.5" ry="3.4" transform="rotate(14 10 -16)" />
                <path d="M-7 -10Q0 -21 7 -10Q10 -4 1 -6Q-10 -4 -7 -10Z" />
                <text y="10" fontSize={copy.isEn ? "10.5" : "12.5"} fontWeight="800" letterSpacing=".5">
                  {copy.stampLabel}
                </text>
                <text y="24" fontFamily="Georgia,serif" fontSize="17">
                  ∞
                </text>
              </g>
            </g>
            <text
              x="176"
              y="130"
              fill="#345849"
              fontFamily="Georgia,serif"
              fontSize="21"
              fontWeight="bold"
              letterSpacing="1.4"
            >
              CLOWDER COFFEE
            </text>
            <path
              d="M29 148H323M29 205H323M29 286H323"
              stroke="#a99982"
              strokeDasharray="4 4"
            />
            <g textAnchor="start" fontSize="15">
              <text x="31" y="182" letterSpacing={copy.isEn ? "1" : "3"}>
                {copy.orderLabel}
              </text>
              <text x="31" y="235" fontSize={copy.isEn ? 13.5 : 15} fontWeight="600">
                {copy.drinkName}
              </text>
              <text x="31" y="265">{copy.extraIceLabel}</text>
            </g>
            <g fontFamily="Menlo,'Courier New',monospace">
              <text x="322" y="187" fontSize="30" fontWeight="bold" textAnchor="end">
                #{KEHAO_ORDER_NUMBER}
              </text>
              <g fontSize="16">
                <text x={copy.isEn ? 215 : 190} y="235">× 1</text>
                <text x={copy.isEn ? 215 : 190} y="265">× ∞</text>
                <g textAnchor="end">
                  <text x="322" y="235">¥ 0.00</text>
                  <text x="322" y="265">¥ 0.00</text>
                </g>
              </g>
            </g>
            <text x="176" y="314" fontSize="13.5">
              {copy.sponsorPrefix}
              <tspan fontWeight="700" fontFamily="Georgia,serif" fontSize="16">
                IceMachine
              </tspan>
              {copy.sponsorSuffix}
            </text>
            <g
              fontSize={copy.isEn ? "14.5" : "16"}
              fontFamily="'Songti SC','Noto Serif CJK SC','STSong',Georgia,serif"
            >
              <text x="176" y="358">
                {copy.thanksLine1}
              </text>
              <text x="176" y="389" fontSize={copy.isEn ? "16.5" : "18"} fontWeight="bold" fill="#305949">
                {copy.thanksLine2}
              </text>
            </g>
            <text x="302" y="427" textAnchor="end" fontSize="14">
              {copy.signature}
            </text>
            <g fill="#644d3f" transform={`translate(73 0) scale(${206 / PR_BARCODE.totalWidth} 1)`}>
              {PR_BARCODE.bars.map((bar, idx) => (
                <rect key={idx} x={bar.x} y="461" width={bar.width} height="17" />
              ))}
            </g>
          </>
        )}
      </g>
    </svg>
  );
}

/**
 * Serializes a rendered SVG element into a crisp PNG Blob at the target pixel dimensions.
 */
export async function renderSvgElementToPngBlob(
  svgEl: SVGSVGElement,
  width: number,
  height: number,
): Promise<Blob> {
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  const serialized = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D unavailable");
  ctx.drawImage(img, 0, 0, width, height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}
