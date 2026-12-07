import { log } from '../data/log.js';
import { element } from './components.js';

// Pure WebGL 1/2 renderer (matrix row 79, F079) for stereo 3D (SBS, OU, Anaglyph),
// 360 equirectangular sphere, and VR180 front hemisphere over video or image sources.

const vertSource = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const fragSource = `
precision mediump float;
uniform sampler2D uTex;
uniform int uStereo;     // 0=mono, 1=sbs, 2=ou, 3=anaglyph-sbs, 4=anaglyph-ou
uniform int uEye;        // 0=left, 1=right
uniform int uProjection; // 0=flat, 1=360, 2=vr180
uniform float uYaw;
uniform float uPitch;
uniform float uFov;
uniform float uAspect;
uniform float uDepth;
varying vec2 vUv;

vec2 mapEye(vec2 uv, int eye) {
  if (uStereo == 1 || uStereo == 3) {
    float x = uv.x * 0.5 + (eye == 1 ? 0.5 : 0.0) + (eye == 1 ? -uDepth : uDepth);
    return vec2(clamp(x, 0.001, 0.999), uv.y);
  }
  if (uStereo == 2 || uStereo == 4) {
    float y = uv.y * 0.5 + (eye == 1 ? 0.5 : 0.0);
    return vec2(clamp(uv.x + (eye == 1 ? -uDepth : uDepth), 0.001, 0.999), y);
  }
  return uv;
}

vec2 projectUv(vec2 screenUv) {
  if (uProjection == 0) {
    return vec2(screenUv.x, 1.0 - screenUv.y);
  }
  float scale = tan(uFov * 0.5);
  vec3 dir = normalize(vec3((screenUv.x * 2.0 - 1.0) * scale * uAspect, (screenUv.y * 2.0 - 1.0) * scale, -1.0));
  float cp = cos(uPitch); float sp = sin(uPitch);
  vec3 p1 = vec3(dir.x, dir.y * cp - dir.z * sp, dir.y * sp + dir.z * cp);
  float cy = cos(uYaw); float sy = sin(uYaw);
  vec3 p2 = vec3(p1.x * cy + p1.z * sy, p1.y, -p1.x * sy + p1.z * cy);
  float lon = atan(p2.x, -p2.z);
  float lat = asin(clamp(p2.y, -1.0, 1.0));
  if (uProjection == 1) {
    return vec2(lon / 6.2831853 + 0.5, 0.5 - lat / 3.1415926);
  }
  return vec2(clamp(lon / 3.1415926 + 0.5, 0.0, 1.0), 0.5 - lat / 3.1415926);
}

void main() {
  vec2 baseUv = projectUv(vUv);
  if (uStereo == 3 || uStereo == 4) {
    vec4 leftC = texture2D(uTex, mapEye(baseUv, 0));
    vec4 rightC = texture2D(uTex, mapEye(baseUv, 1));
    gl_FragColor = vec4(leftC.r, rightC.g, rightC.b, 1.0);
  } else {
    gl_FragColor = texture2D(uTex, mapEye(baseUv, uEye));
  }
}`;

function compile(gl, type, source) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(info || 'Shader compile error');
  }
  return sh;
}

const stereoEnum = { mono: 0, sbs: 1, ou: 2, 'anaglyph-sbs': 3, 'anaglyph-ou': 4 };
const projEnum = { flat: 0, '360': 1, vr180: 2 };

export function createStereoWebGl({ source, isVideo = true, onUnavailable = () => {} } = {}) {
  const canvas = element('canvas', { class: 'stereo-webgl-canvas', hidden: true });
  let gl = null;
  let program = null;
  let texture = null;
  let buffer = null;
  let uniforms = {};
  let active = false;
  let rafId = 0;
  let disposed = false;
  let yaw = 0;
  let pitch = 0;
  let fov = Math.PI / 2;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let mode = { stereo: 'mono', projection: 'flat', eye: 'left', depth: 0 };

  function initGl() {
    if (gl) return true;
    try {
      gl = canvas.getContext('webgl', { alpha: false, antialias: true });
      if (!gl) return false;
      const vs = compile(gl, gl.VERTEX_SHADER, vertSource);
      const fs = compile(gl, gl.FRAGMENT_SHADER, fragSource);
      program = gl.createProgram();
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
      gl.useProgram(program);
      buffer = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(program, 'aPos');
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      uniforms = {
        uStereo: gl.getUniformLocation(program, 'uStereo'),
        uEye: gl.getUniformLocation(program, 'uEye'),
        uProjection: gl.getUniformLocation(program, 'uProjection'),
        uYaw: gl.getUniformLocation(program, 'uYaw'),
        uPitch: gl.getUniformLocation(program, 'uPitch'),
        uFov: gl.getUniformLocation(program, 'uFov'),
        uAspect: gl.getUniformLocation(program, 'uAspect'),
        uDepth: gl.getUniformLocation(program, 'uDepth'),
      };
      return true;
    } catch (error) {
      log.info(`WebGL stereo unavailable (${error && error.message})`);
      gl = null;
      return false;
    }
  }

  function renderOnce() {
    if (!gl || !active || disposed) return;
    const w = canvas.clientWidth || 640;
    const h = canvas.clientHeight || 360;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    const ready = isVideo ? source.readyState >= 2 : source.complete && source.naturalWidth > 0;
    if (ready) {
      try {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } catch (error) {
        log.info(`WebGL texture upload blocked (${error && error.name})`);
        setActive(false);
        onUnavailable('cors-tainted');
        return;
      }
    }
    gl.uniform1i(uniforms.uStereo, stereoEnum[mode.stereo] ?? 0);
    gl.uniform1i(uniforms.uEye, mode.eye === 'right' ? 1 : 0);
    gl.uniform1i(uniforms.uProjection, projEnum[mode.projection] ?? 0);
    gl.uniform1f(uniforms.uYaw, yaw);
    gl.uniform1f(uniforms.uPitch, pitch);
    gl.uniform1f(uniforms.uFov, fov);
    gl.uniform1f(uniforms.uAspect, w / Math.max(1, h));
    gl.uniform1f(uniforms.uDepth, Number(mode.depth) || 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function loop() {
    if (!active || disposed) return;
    renderOnce();
    if (isVideo) rafId = requestAnimationFrame(loop);
  }

  function setActive(next) {
    if (next && !initGl()) {
      canvas.hidden = true;
      active = false;
      onUnavailable('no-webgl');
      return false;
    }
    active = Boolean(next);
    canvas.hidden = !active;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (active) loop();
    return active;
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (mode.projection === 'flat') return;
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture?.(event.pointerId);
  });
  canvas.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    yaw -= (event.clientX - lastX) * 0.005;
    pitch = Math.max(-1.4, Math.min(1.4, pitch + (event.clientY - lastY) * 0.005));
    lastX = event.clientX;
    lastY = event.clientY;
    if (!isVideo) renderOnce();
  });
  canvas.addEventListener('pointerup', () => { dragging = false; });
  canvas.addEventListener('pointercancel', () => { dragging = false; });
  canvas.addEventListener('wheel', (event) => {
    if (mode.projection === 'flat') return;
    event.preventDefault();
    fov = Math.max(0.4, Math.min(2.2, fov + (event.deltaY > 0 ? 0.08 : -0.08)));
    if (!isVideo) renderOnce();
  }, { passive: false });
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    setActive(false);
  });

  return {
    canvas,
    isActive: () => active,
    configure(nextMode) {
      mode = { ...mode, ...nextMode };
      const needed = mode.stereo !== 'mono' || mode.projection !== 'flat';
      const ok = setActive(needed);
      if (ok && !isVideo) renderOnce();
      return ok;
    },
    redraw() {
      if (active) renderOnce();
    },
    dispose() {
      disposed = true;
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (gl) {
        if (texture) gl.deleteTexture(texture);
        if (buffer) gl.deleteBuffer(buffer);
        if (program) gl.deleteProgram(program);
      }
      gl = null;
    },
  };
}
