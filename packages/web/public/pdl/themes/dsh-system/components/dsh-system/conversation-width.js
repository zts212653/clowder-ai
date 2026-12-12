/* @layer: transitional-shim
 * @host-contract: #stream, .composer-wrap and PDL pointer events
 * @shim-until: Host exposes shared reading width and native resize handles. */
'use strict';

(function () {
  const widthKey = 'dsh-workbench.conversation-width';
  const minimum = 640;
  const gutterBudget = 176;
  const saved = store.get(widthKey, null);
  let preferred = Number.isFinite(saved) && saved >= minimum ? saved : null;
  let mounted, readingWidth, handleMetrics;

  const drawChat = PDL_BLOCKS.chatpage;
  PDL_BLOCKS.chatpage = function (block, scope, root) {
    const html = drawChat(block, scope, root);
    if ((block.key || 'main.chat') !== 'main.chat') return html;
    // Keyed children keep pointer capture when the host updates the chat or Workspace.
    const handles = ['left', 'right'].map(side => {
      const label = S.lang === 'en'
        ? `Resize conversation width (${side} edge)`
        : `调整会话正文宽度（${side === 'left' ? '左' : '右'}侧）`;
      return `<div data-k="dsh-reading-${side}" data-dsh-width-handle="${side}" role="separator" aria-orientation="vertical" aria-valuemin="${minimum}" aria-label="${h(label)}" data-tip="${h(label)}" tabindex="0"${mounted ? handleMetrics : ' hidden'}></div>`;
    }).join('');
    // Keep the measured width in the host patch so its first layout uses the same reading column.
    const view = readingWidth ? html.replace(/^<div class="chat"[^>]*>/, opening => {
      const rule = '--dsh-reading-width: ' + readingWidth + ';';
      const inlineStyle = / style="([^"]*)"/;
      if (!inlineStyle.test(opening)) return opening.slice(0, -1) + ' style="' + rule + '">';
      return opening.replace(inlineStyle, (_, styles) => {
        const prior = styles.trimEnd();
        const separator = prior ? (prior.endsWith(';') ? ' ' : '; ') : '';
        return ' style="' + prior + separator + rule + '"';
      });
    }) : html;
    return view.slice(0, -6) + handles + '</div>';
  };

  onRender(() => {
    const surface = document.querySelector('.chat[data-ocontainer="main.chat"]:not(.layer-covered *)');
    if (mounted && mounted.handles.every(handle => handle.parentElement === surface)) {
      mounted.sync();
      return;
    }
    mounted?.dispose();
    mounted = null;
    if (!surface) return;

    const handles = [...surface.querySelectorAll(':scope > [data-dsh-width-handle]')];
    if (!handles.length) return;
    let surfaceWidth = surface.clientWidth;
    const maxWidth = () => Math.max(minimum, surfaceWidth - gutterBudget);
    const clamp = width => Math.round(Math.min(maxWidth(), Math.max(minimum, width)));
    let drag;

    function paint(width) {
      const resolved = clamp(width ?? Math.max(680, Math.min(surfaceWidth * 0.64, 920)));
      readingWidth = resolved + 'px';
      if (surface.style.getPropertyValue('--dsh-reading-width') !== readingWidth)
        surface.style.setProperty('--dsh-reading-width', readingWidth);
      const maximum = maxWidth();
      const hidden = maximum <= minimum;
      // Keep the next keyed patch from hiding both handles only to show them again in onRender.
      handleMetrics = `${hidden ? ' hidden' : ''} aria-valuemax="${maximum}" aria-valuenow="${resolved}"`;
      handles.forEach(handle => {
        if (handle.hidden !== hidden) handle.hidden = hidden;
        if (handle.getAttribute('aria-valuemax') !== String(maximum)) handle.setAttribute('aria-valuemax', maximum);
        if (handle.getAttribute('aria-valuenow') !== String(resolved)) handle.setAttribute('aria-valuenow', resolved);
      });
      if (drag) {
        drag.handle.setAttribute('data-dragging', '');
        drag.handle.style.setProperty('--dsh-width-marker-y', `${drag.markerY}px`);
      }
    }

    function commit(width) {
      preferred = clamp(width);
      store.set(widthKey, preferred);
      paint(preferred);
    }

    handles.forEach(handle => {
      const direction = handle.dataset.dshWidthHandle === 'right' ? 1 : -1;
      const dragWidth = x => drag.start + 2 * direction * (x - drag.x);
      handle.addEventListener('pointerdown', event => {
        if (event.button !== 0 || drag) return;
        event.preventDefault();
        handle.setPointerCapture(event.pointerId);
        const width = Number(handle.getAttribute('aria-valuenow'));
        drag = { id: event.pointerId, handle, x: event.clientX, start: width, width, markerY: event.clientY - handle.getBoundingClientRect().top };
        paint(width);
      });
      handle.addEventListener('pointermove', event => {
        if (drag?.id !== event.pointerId) return;
        drag.width = dragWidth(event.clientX);
        drag.markerY = event.clientY - handle.getBoundingClientRect().top;
        paint(drag.width);
      });
      const stopDrag = event => {
        if (drag?.id !== event.pointerId) return;
        const width = dragWidth(event.clientX);
        const changed = clamp(width) !== drag.start;
        drag = null;
        handle.removeAttribute('data-dragging');
        handle.style.removeProperty('--dsh-width-marker-y');
        if (event.type === 'pointerup' && changed) commit(width);
        else paint(preferred);
      };
      ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => handle.addEventListener(type, stopDrag));
      handle.addEventListener('keydown', event => {
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        const width = Number(handle.getAttribute('aria-valuenow'));
        const next = clamp(width + step * direction * 16);
        if (next !== width) commit(next);
      });
      handle.addEventListener('wheel', event => {
        if (event.ctrlKey || !event.deltaY) return;
        const stream = surface.querySelector(':scope > #stream');
        event.preventDefault();
        const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stream.clientHeight : 1;
        stream.scrollBy({ top: event.deltaY * scale });
      });
    });

    let observedWidth;
    let frame = 0;
    const sync = () => paint(drag?.width ?? preferred);
    sync();
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width;
      if (width == null || (observedWidth != null && Math.abs(width - observedWidth) < 1)) return;
      observedWidth = width;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        surfaceWidth = surface.clientWidth;
        sync();
      });
    });
    observer.observe(surface);
    mounted = { handles, sync, dispose() {
      observer.disconnect();
      cancelAnimationFrame(frame);
    } };
  });
})();
