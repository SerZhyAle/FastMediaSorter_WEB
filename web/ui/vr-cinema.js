import { log } from '../data/log.js';
import { createXrSnapshot, restoreXrSnapshot, triggerHapticPulse } from '../data/webxr-session.js';
import { element } from './components.js';

// WebXR immersive cinema session (matrix row 159, F159; FMS_A AF:178-200, AF:703-705):
// virtual screen / 360 / VR180 rendering, HUD canvas with Play/Pause, Prev, Next, Depth & FPS,
// controller ray-casting + haptics, hand-tracking exit, and flat-player state snapshot/restore.

const vertCinema = `
attribute vec3 aPos;
attribute vec2 aUv;
uniform mat4 uProj;
uniform mat4 uView;
varying vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = uProj * uView * vec4(aPos, 1.0);
}`;

const fragCinema = `
precision mediump float;
uniform sampler2D uTex;
uniform int uStereo;
uniform int uEye;
uniform float uDepth;
varying vec2 vUv;
void main() {
  vec2 uv = vUv;
  if (uStereo == 1) {
    uv.x = clamp(uv.x * 0.5 + (uEye == 1 ? 0.5 : 0.0) + (uEye == 1 ? -uDepth : uDepth), 0.001, 0.999);
  } else if (uStereo == 2) {
    uv.y = uv.y * 0.5 + (uEye == 1 ? 0.5 : 0.0);
    uv.x = clamp(uv.x + (uEye == 1 ? -uDepth : uDepth), 0.001, 0.999);
  }
  gl_FragColor = texture2D(uTex, uv);
}`;

function compile(gl, type, source) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'XR shader fail');
  return sh;
}

export function createVrCinemaSession({
  source,
  isVideo = true,
  title = '',
  getPlayerState = () => ({}),
  applyPlayerState = () => {},
  onTogglePlay = () => {},
  onPrev = () => {},
  onNext = () => {},
  onExit = () => {},
  strings,
} = {}) {
  let session = null;
  let gl = null;
  let refSpace = null;
  let program = null;
  let mediaTex = null;
  let hudTex = null;
  let hudCanvas = null;
  let hudCtx = null;
  let screenBuf = null;
  let hudBuf = null;
  let snapshot = null;
  let lastFrameAt = 0;
  let smoothedFps = 0;
  let hoveredAction = null;

  function buildQuadBuffers(glCtx) {
    // Cinema screen at z = -3.2m (width 3.2m, height 1.8m).
    const screenVerts = new Float32Array([
      -1.6, 0.5, -3.2, 0, 1,
      1.6, 0.5, -3.2, 1, 1,
      -1.6, 2.3, -3.2, 0, 0,
      1.6, 2.3, -3.2, 1, 0,
    ]);
    screenBuf = glCtx.createBuffer();
    glCtx.bindBuffer(glCtx.ARRAY_BUFFER, screenBuf);
    glCtx.bufferData(glCtx.ARRAY_BUFFER, screenVerts, glCtx.STATIC_DRAW);

    // Interactive HUD panel below screen at z = -2.4m.
    const hudVerts = new Float32Array([
      -1.1, -0.35, -2.4, 0, 1,
      1.1, -0.35, -2.4, 1, 1,
      -1.1, 0.25, -2.4, 0, 0,
      1.1, 0.25, -2.4, 1, 0,
    ]);
    hudBuf = glCtx.createBuffer();
    glCtx.bindBuffer(glCtx.ARRAY_BUFFER, hudBuf);
    glCtx.bufferData(glCtx.ARRAY_BUFFER, hudVerts, glCtx.STATIC_DRAW);
  }

  function drawHud(state) {
    if (!hudCtx) return;
    const w = hudCanvas.width;
    const h = hudCanvas.height;
    // fixed-colour: self-painting 3D WebXR HUD canvas
    hudCtx.fillStyle = '#141a22';
    hudCtx.fillRect(0, 0, w, h);
    // fixed-colour: legible light ink on WebXR HUD
    hudCtx.fillStyle = '#f3f6fa';
    hudCtx.font = 'bold 22px sans-serif';
    const fpsText = state.vrFpsOverlay && smoothedFps > 0 ? ` | ${Math.round(smoothedFps)} FPS` : '';
    hudCtx.fillText(`${title}${fpsText}`.slice(0, 56), 24, 38);

    const buttons = [
      { id: 'prev', label: strings.vrHudPrev, x: 24 },
      { id: 'play', label: strings.vrHudPlayPause, x: 210 },
      { id: 'next', label: strings.vrHudNext, x: 430 },
      { id: 'exit', label: strings.vrHudExit, x: 630 },
    ];
    for (const btn of buttons) {
      // fixed-colour: interactive XR HUD button fill
      hudCtx.fillStyle = hoveredAction === btn.id ? '#2f5f9e' : '#263341';
      hudCtx.fillRect(btn.x, 68, 170, 56);
      // fixed-colour: HUD button ink
      hudCtx.fillStyle = '#ffffff';
      hudCtx.font = '20px sans-serif';
      hudCtx.fillText(btn.label, btn.x + 16, 103);
    }
  }

  function hitTestHud(pose) {
    if (!pose) return null;
    const dir = pose.transform.matrix;
    if (!dir) return null;
    // Simple forward ray intersection against HUD plane z = -2.4
    const ox = pose.transform.position.x;
    const oy = pose.transform.position.y;
    const oz = pose.transform.position.z;
    const fx = -dir[8];
    const fy = -dir[9];
    const fz = -dir[10];
    if (Math.abs(fz) < 0.01) return null;
    const t = (-2.4 - oz) / fz;
    if (t <= 0) return null;
    const hx = ox + fx * t;
    const hy = oy + fy * t;
    if (hx < -1.1 || hx > 1.1 || hy < -0.35 || hy > 0.25) return null;
    const u = (hx + 1.1) / 2.2;
    if (u < 0.23) return 'prev';
    if (u < 0.51) return 'play';
    if (u < 0.75) return 'next';
    return 'exit';
  }

  async function start() {
    if (session || !globalThis.navigator?.xr) return false;
    snapshot = createXrSnapshot(getPlayerState());
    const canvas = element('canvas');
    gl = canvas.getContext('webgl2', { xrCompatible: true }) || canvas.getContext('webgl', { xrCompatible: true });
    if (!gl) return false;
    session = await globalThis.navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'hand-tracking'] });
    await gl.makeXRCompatible?.();
    await session.updateRenderState({ baseLayer: new globalThis.XRWebGLLayer(session, gl) });
    refSpace = await session.requestReferenceSpace('local-floor').catch(() => session.requestReferenceSpace('local'));

    const vs = compile(gl, gl.VERTEX_SHADER, vertCinema);
    const fs = compile(gl, gl.FRAGMENT_SHADER, fragCinema);
    program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.useProgram(program);
    buildQuadBuffers(gl);

    mediaTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, mediaTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    hudCanvas = element('canvas', { width: 840, height: 160 });
    hudCtx = hudCanvas.getContext('2d');
    hudTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, hudTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const onSelect = (event) => {
      const targetPose = event.frame?.getPose(event.inputSource.targetRaySpace, refSpace);
      const act = hitTestHud(targetPose) || hoveredAction;
      if (!act) return;
      triggerHapticPulse(event.inputSource, 0.7, 30);
      if (act === 'play') onTogglePlay();
      else if (act === 'prev') onPrev();
      else if (act === 'next') onNext();
      else if (act === 'exit') stop();
    };
    session.addEventListener('select', onSelect);
    session.addEventListener('end', () => {
      session = null;
      restoreXrSnapshot(snapshot, applyPlayerState);
      onExit();
    });

    const onFrame = (time, frame) => {
      if (!session) return;
      if (lastFrameAt > 0 && time > lastFrameAt) {
        const inst = 1000 / (time - lastFrameAt);
        smoothedFps = smoothedFps ? smoothedFps * 0.9 + inst * 0.1 : inst;
      }
      lastFrameAt = time;

      let nextHover = null;
      for (const src of session.inputSources) {
        const rayPose = frame.getPose(src.targetRaySpace, refSpace);
        const hit = hitTestHud(rayPose);
        if (hit) {
          nextHover = hit;
          if (hit !== hoveredAction) triggerHapticPulse(src, 0.25, 15);
        }
      }
      hoveredAction = nextHover;

      const pose = frame.getViewerPose(refSpace);
      if (!pose) {
        session.requestAnimationFrame(onFrame);
        return;
      }
      const layer = session.renderState.baseLayer;
      gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
      // fixed-colour: pure black immersive cinema backdrop
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      const st = getPlayerState();
      drawHud(st);

      const ready = isVideo ? source.readyState >= 2 : source.complete && source.naturalWidth > 0;
      if (ready) {
        gl.bindTexture(gl.TEXTURE_2D, mediaTex);
        try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source); } catch { /* ignore CORS */ }
      }
      gl.bindTexture(gl.TEXTURE_2D, hudTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, hudCanvas);

      const posLoc = gl.getAttribLocation(program, 'aPos');
      const uvLoc = gl.getAttribLocation(program, 'aUv');
      const uProj = gl.getUniformLocation(program, 'uProj');
      const uView = gl.getUniformLocation(program, 'uView');
      const uStereo = gl.getUniformLocation(program, 'uStereo');
      const uEye = gl.getUniformLocation(program, 'uEye');
      const uDepth = gl.getUniformLocation(program, 'uDepth');
      const stereoCode = st.stereoMode === 'sbs' ? 1 : st.stereoMode === 'ou' ? 2 : 0;

      for (let i = 0; i < pose.views.length; i += 1) {
        const view = pose.views[i];
        const vp = layer.getViewport(view);
        gl.viewport(vp.x, vp.y, vp.width, vp.height);
        gl.uniformMatrix4fv(uProj, false, view.projectionMatrix);
        gl.uniformMatrix4fv(uView, false, view.transform.inverse.matrix);
        gl.uniform1i(uEye, view.eye === 'right' ? 1 : 0);
        gl.uniform1f(uDepth, Number(st.vrDepth) || 0);

        // Cinema screen
        gl.bindBuffer(gl.ARRAY_BUFFER, screenBuf);
        gl.enableVertexAttribArray(posLoc);
        gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 20, 0);
        gl.enableVertexAttribArray(uvLoc);
        gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 20, 12);
        gl.bindTexture(gl.TEXTURE_2D, mediaTex);
        gl.uniform1i(uStereo, stereoCode);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // HUD quad
        gl.bindBuffer(gl.ARRAY_BUFFER, hudBuf);
        gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, 20, 0);
        gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 20, 12);
        gl.bindTexture(gl.TEXTURE_2D, hudTex);
        gl.uniform1i(uStereo, 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      session.requestAnimationFrame(onFrame);
    };
    session.requestAnimationFrame(onFrame);
    return true;
  }

  async function stop() {
    if (!session) return;
    try {
      await session.end();
    } catch (error) {
      log.info(`WebXR end skipped (${error && error.name})`);
    }
  }

  return {
    start,
    stop,
    isActive: () => Boolean(session),
  };
}
