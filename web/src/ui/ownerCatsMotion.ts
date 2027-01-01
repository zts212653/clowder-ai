/** 展开 / 收起时，猫头在「一串」和「各自的格子」之间走位，下面的内容跟着滑动。只动位移和透明度。 */
export interface CatFoldSnapshot {
  heads: DOMRect[];
  more: DOMRect | undefined;
  height: number;
}

const EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const catHeads = (row: HTMLElement) => [...row.querySelectorAll<HTMLElement>("[data-cat-head]")];

export function captureCatFold(row: HTMLElement): CatFoldSnapshot {
  return {
    heads: catHeads(row).map((el) => el.getBoundingClientRect()),
    more: row.querySelector(".oc-more")?.getBoundingClientRect(),
    height: row.offsetHeight,
  };
}

export function playCatFold(row: HTMLElement, before: CatFoldSnapshot): void {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const shift = before.height - row.offsetHeight;
  let level: HTMLElement | null = row;
  while (level && !/auto|scroll/.test(getComputedStyle(level).overflowY)) {
    for (let next = level.nextElementSibling; next; next = next.nextElementSibling) {
      next.animate([{ transform: `translateY(${shift}px)` }, { transform: "none" }], { duration: 200, easing: EASING });
    }
    level = level.parentElement;
  }

  catHeads(row).forEach((el, i) => {
    const from = before.heads[i] ?? before.more;
    if (!from) return;
    const to = el.getBoundingClientRect();
    const dx = from.x + from.width / 2 - to.x - to.width / 2;
    const dy = from.y + from.height / 2 - to.y - to.height / 2;
    el.animate(
      [
        { transform: `translate(${dx}px, ${dy}px)`, opacity: before.heads[i] ? 1 : 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 200, delay: Math.min(i, 8) * 12, easing: EASING, fill: "backwards" },
    );
  });
}
