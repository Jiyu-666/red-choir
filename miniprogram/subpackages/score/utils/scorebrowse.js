function clampScrollTop(top, maxScrollTop) {
  return Math.max(0, Math.min(maxScrollTop, Number(top) || 0));
}

function visibleMeasureNumberAt(layout, viewportWidth, scrollTop, fallback = 1) {
  const width = layout?.pages?.[0]?.widthPt;
  if (!(width > 0 && viewportWidth > 0)) return fallback;
  const top = scrollTop * width / viewportWidth;
  const probe = (scrollTop + 28) * width / viewportWidth;
  const targets = layout.measureHitTargets?.[0] || [];
  const target = targets.find(({ yPt, hPt }) => yPt <= probe && yPt + hPt >= probe)
    || targets.find(({ yPt }) => yPt >= top)
    || targets.find(({ yPt, hPt }) => yPt + hPt >= top)
    || targets[targets.length - 1];
  return target ? target.measureNumber || String(target.measureIndex + 1) : fallback;
}

function touchPoint(event) {
  const touch = event?.touches?.[0] || event?.changedTouches?.[0];
  const x = touch?.clientX ?? touch?.x;
  const y = touch?.clientY ?? touch?.y;
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function canvasTapCoordinates(event) {
  const touch = event?.changedTouches?.[0] || event?.touches?.[0];
  if (Number.isFinite(touch?.clientX) && Number.isFinite(touch?.clientY)) {
    return { x: touch.clientX, y: touch.clientY, space: 'viewport' };
  }
  if (Number.isFinite(touch?.x) && Number.isFinite(touch?.y)) {
    return { x: touch.x, y: touch.y, space: 'canvas' };
  }
  const detail = event?.detail;
  if (Number.isFinite(detail?.x) && Number.isFinite(detail?.y)) {
    return { x: detail.x, y: detail.y, space: 'page' };
  }
  return null;
}

function resolveCanvasTapPoint(event, rect, viewportWidth, viewportHeight, scrollOffset) {
  const coordinates = canvasTapCoordinates(event);
  if (!coordinates || !(rect?.width > 0 && rect.height > 0)) return null;
  let { x, y } = coordinates;
  if (coordinates.space !== 'canvas') {
    x -= rect.left;
    y -= rect.top;
  }
  if (coordinates.space === 'page') {
    x -= scrollOffset?.scrollLeft ?? 0;
    y -= scrollOffset?.scrollTop ?? 0;
  }
  const xPx = x * viewportWidth / rect.width;
  const yPx = y * viewportHeight / rect.height;
  return Number.isFinite(xPx) && Number.isFinite(yPx) ? { xPx, yPx } : null;
}

function queryCanvasTapRect(page, selector, event) {
  const coordinates = canvasTapCoordinates(event);
  if (!coordinates || typeof wx.createSelectorQuery !== 'function') return [];
  return new Promise((resolve) => {
    const query = wx.createSelectorQuery().in(page);
    const rect = query.select(selector).fields({ rect: true, size: true });
    if (coordinates.space === 'page' && typeof query.selectViewport === 'function') {
      query.selectViewport().scrollOffset();
    }
    rect.exec((result) => resolve(result || []));
  });
}

function createScorePan({ pause, moveBy, commit }) {
  let touch = null;
  let inertia = null;

  function cancel() {
    touch = null;
    if (inertia != null) clearTimeout(inertia);
    inertia = null;
  }

  return {
    get active() { return !!touch?.moved || inertia != null; },
    cancel,
    start(event) {
      const wasGliding = inertia != null;
      cancel();
      if (wasGliding) commit();
      const point = touchPoint(event);
      if (!point) return;
      const { x, y } = point;
      touch = { startX: x, startY: y, lastY: y, lastTime: Date.now(), moved: false, velocity: 0, wasGliding };
    },
    move(event) {
      const point = touchPoint(event);
      if (!touch || !point) return;
      const { x, y } = point;
      const time = Date.now();
      const startedMoving = !touch.moved && Math.hypot(x - touch.startX, y - touch.startY) > 8;
      if (startedMoving) {
        touch.moved = true;
        pause();
      }
      const dy = (startedMoving ? touch.startY : touch.lastY) - y;
      const elapsed = Math.max(8, time - touch.lastTime);
      touch.lastY = y;
      touch.lastTime = time;
      if (touch.moved) {
        const speed = Math.max(-3, Math.min(3, dy / elapsed));
        touch.velocity = 0.6 * touch.velocity + 0.4 * speed;
        moveBy(dy);
      }
    },
    end() {
      const ended = touch;
      touch = null;
      if (!ended?.moved) return !!ended?.wasGliding;
      commit();
      let velocity = ended.velocity;
      if (Math.abs(velocity) > 0.15 && Date.now() - ended.lastTime <= 120) {
        const glide = () => {
          const pending = inertia;
          const boundary = moveBy(velocity * 16);
          if (inertia !== pending) return;
          velocity *= 0.90;
          if (boundary || Math.abs(velocity) < 0.05) {
            cancel();
            commit();
            return;
          }
          queueGlide();
        };
        const queueGlide = () => {
          inertia = setTimeout(glide, 16);
          inertia?.unref?.();
        };
        queueGlide();
      }
      return true;
    },
  };
}

// The canvas already moved when we write scroll-top. Ignore its matching native echo.
function createScrollViewSync(page, property) {
  let nativeTop = 0;
  let target;
  let stagingTop;
  let expires = 0;
  let revision = 0;
  return {
    isEcho(top) {
      nativeTop = top;
      return Date.now() <= expires && (Math.abs(top - target) <= 1 || top === stagingTop);
    },
    write(top, patch) {
      const id = ++revision;
      target = top;
      stagingTop = undefined;
      expires = Date.now() + 250;
      const update = () => {
        if (id === revision) page.setData({ ...patch, [property]: top });
      };
      if (page.data[property] === top && Math.abs(nativeTop - top) > 1) {
        // A wheel scroll can move the native view without changing the last bound value.
        stagingTop = nativeTop;
        page.setData({ [property]: stagingTop }, update);
      } else {
        update();
      }
    },
    cancel() {
      revision++;
      expires = 0;
    },
  };
}

module.exports = {
  clampScrollTop, visibleMeasureNumberAt, createScorePan, createScrollViewSync, resolveCanvasTapPoint, queryCanvasTapRect,
};

const MIN_ZOOM = 0.75;
const MAX_ZOOM = 2.5;
const TAP_SLOP_PX = 4;

function clampZoom(zoom, minZoom = MIN_ZOOM, maxZoom = MAX_ZOOM) {
  return Math.max(minZoom, Math.min(maxZoom, Number.isFinite(zoom) ? zoom : 1));
}

function clampPan({ panX, panY, zoomScale = 1, viewportWidth, viewportHeight, contentHeight }) {
  return {
    panX: clampScrollTop(panX, Math.max(0, viewportWidth * zoomScale - viewportWidth)),
    panY: clampScrollTop(panY, Math.max(0, contentHeight * zoomScale - viewportHeight)),
  };
}

function createGestureArbitrator({ getView, onChange, onTap = () => {}, onGesture = () => {}, onCommit = () => {} }) {
  let touch = null;
  let inertia = null;

  function cancel() {
    touch = null;
    if (inertia != null) clearTimeout(inertia);
    inertia = null;
  }

  function points(event) {
    return Array.from(event?.touches || []).slice(0, 2).map(({ x, y, clientX, clientY }) => ({
      x: x ?? clientX, y: y ?? clientY,
    })).filter(({ x, y }) => Number.isFinite(x) && Number.isFinite(y));
  }

  function apply(view, zoomScale, panX, panY) {
    const pan = clampPan({ ...view, zoomScale, panX, panY });
    onChange({ zoomScale, ...pan });
    return pan;
  }

  function pinchGeometry([a, b]) {
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  function rebase(fingers) {
    touch.pinch = null;
    touch.lastTime = Date.now();
    touch.vx = touch.vy = 0;
    touch.last = fingers[0];
    if (fingers.length === 2) {
      if (!touch.pinched && !touch.moved) onGesture();
      touch.pinched = true;
      const view = getView();
      const center = pinchGeometry(fingers);
      touch.pinch = { distance: center.distance, zoom: view.zoomScale,
        ux: (center.x + view.panX) / view.zoomScale, uy: (center.y + view.panY) / view.zoomScale };
    }
  }

  function move(event) {
    const fingers = points(event);
    if (!touch) return;
    if (!fingers.length) return cancel();
    if ((fingers.length === 2) !== !!touch.pinch) {
      rebase(fingers);
      return;
    }
    const view = getView();
    if (touch.pinch) {
      const center = pinchGeometry(fingers);
      const { distance, zoom, ux, uy } = touch.pinch;
      if (distance === 0) {
        rebase(fingers);
        return;
      }
      const scale = clampZoom(zoom * center.distance / distance);
      apply(view, scale, ux * scale - center.x, uy * scale - center.y);
      return;
    }
    const point = fingers[0];
    const { last, origin } = touch;
    const now = Date.now();
    if (!touch.moved && !touch.pinched && Math.hypot(point.x - origin.x, point.y - origin.y) < TAP_SLOP_PX) return;
    if (!touch.moved && !touch.pinched) onGesture();
    touch.moved = true;
    const dx = last.x - point.x;
    const dy = last.y - point.y;
    if (dx === 0 && dy === 0) return;
    const elapsed = Math.max(8, now - touch.lastTime);
    touch.vx = 0.6 * touch.vx + 0.4 * Math.max(-3, Math.min(3, dx / elapsed));
    touch.vy = 0.6 * touch.vy + 0.4 * Math.max(-3, Math.min(3, dy / elapsed));
    touch.last = point;
    touch.lastTime = now;
    apply(view, view.zoomScale, view.panX + dx, view.panY + dy);
  }

  function glide(vx, vy) {
    const queue = () => {
      inertia = setTimeout(() => {
        const timer = inertia;
        const view = getView();
        const { panX, panY } = apply(view, view.zoomScale, view.panX + vx * 16, view.panY + vy * 16);
        if (timer !== inertia) return;
        vx = panX === view.panX ? 0 : vx * 0.90;
        vy = panY === view.panY ? 0 : vy * 0.90;
        if (Math.hypot(vx, vy) >= 0.05) queue();
        else {
          inertia = null;
          onCommit();
        }
      }, 16);
      inertia?.unref?.();
    };
    queue();
  }

  return {
    get active() { return !!(touch?.moved || touch?.pinched || inertia != null); },
    cancel,
    start(event) {
      const fingers = points(event?.touches?.length ? event : { touches: event?.changedTouches });
      if (!fingers.length) return;
      if (!touch) {
        const arrested = inertia != null;
        cancel();
        if (arrested) onCommit();
        touch = { origin: fingers[0], arrested };
      }
      rebase(fingers);
    },
    move,
    end(event) {
      if (!touch) return false;
      const fingers = points(event);
      if (fingers.length) {
        rebase(fingers);
        return true;
      }
      if (!touch.pinch && event?.changedTouches?.length) move({ touches: event.changedTouches });
      const ended = touch;
      touch = null;
      if (ended.moved || ended.pinched) {
        onCommit();
        if (Math.hypot(ended.vx, ended.vy) > 0.15 && Date.now() - ended.lastTime <= 120) glide(ended.vx, ended.vy);
      } else if (!ended.arrested) onTap(event);
      return !!(ended.moved || ended.pinched || ended.arrested);
    },
  };
}

Object.assign(module.exports, { MIN_ZOOM, MAX_ZOOM, TAP_SLOP_PX, clampZoom, clampPan, createGestureArbitrator });
