// Adapted from the WebRenew skills hero. The canvas draws one pixel per Bayer cell.
(() => {
  const vertexSource = `
attribute vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;
  const fragmentSource = `
precision highp float;

uniform float iTime;
uniform vec3 iResolution;

uniform float uCenter;

uniform vec3 uBaseColor;
uniform vec3 uAccentColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 r = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = r * p * 2.02 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}

float bayer2(vec2 a) {
  a = floor(a);
  return fract(a.x / 2.0 + a.y * a.y * 0.75);
}
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 cell = floor(fragCoord);
  vec2 p = (cell + 0.5 - vec2(uCenter, 0.50) * iResolution.xy) / iResolution.y;

  float t = iTime * 0.15;
  vec2 q = vec2(fbm(p * 2.0 + vec2(0.0, t)), fbm(p * 2.0 + vec2(5.2, 1.3) - t));
  float f = fbm(p * 2.0 + 2.0 * q + vec2(t * 0.5, -t * 0.3));

  float band = 0.5 + 0.5 * sin((p.x + p.y) * 3.0 - iTime * 0.4);
  float v = smoothstep(0.3, 0.8, f);
  v *= mix(0.7, 1.0, band);
  v *= 1.0 - 0.6 * dot(p, p);
  v = clamp(v * 1.35, 0.0, 1.0);

  float th = bayer8(cell) + 1.0 / 128.0;

  vec3 midGray = uBaseColor + vec3(0.07);
  float s = v * 2.0;
  vec3 col;
  if (s < 1.0) {
    col = (s > th) ? midGray : uBaseColor;
  } else {
    col = ((s - 1.0) > th) ? uAccentColor : midGray;
  }

  fragColor = vec4(col, 1.0);
}

void main() {
  vec4 color;
  mainImage(color, gl_FragCoord.xy);
  gl_FragColor = color;
}
`;
  const canvas = document.getElementById("dither");
  const field = canvas.parentElement;
  const control = document.querySelector(".playback");
  const gl = canvas.getContext("webgl", { alpha: false, antialias: false, powerPreference: "low-power" });
  if (!gl) return;
  function compile(type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
    return null;
  }
  const vertex = compile(gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) return;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "aPosition");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const tokens = getComputedStyle(field);
  for (const [name, token] of [
    ["uBaseColor", "--bg"],
    ["uAccentColor", "--green"],
  ]) {
    const rgb = tokens
      .getPropertyValue(token)
      .trim()
      .slice(1)
      .match(/../g)
      .map((value) => parseInt(value, 16) / 255);
    gl.uniform3fv(gl.getUniformLocation(program, name), rgb);
  }
  const resolution = gl.getUniformLocation(program, "iResolution");
  const center = gl.getUniformLocation(program, "uCenter");
  const time = gl.getUniformLocation(program, "iTime");
  const preference = matchMedia("(prefers-reduced-motion: reduce)");
  let paused = preference.matches;
  let visible = false;
  let animation = 0;
  let previous = null;
  let seconds = 0;

  function draw() {
    gl.uniform1f(time, seconds);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function resize() {
    canvas.width = Math.max(1, Math.round(field.clientWidth / 3));
    canvas.height = Math.max(1, Math.round(field.clientHeight / 3));
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform3f(resolution, canvas.width, canvas.height, 1);
    gl.uniform1f(center, field.clientWidth < 620 ? 0.72 : 0.66);
    draw();
  }
  function tick(now) {
    if (previous === null) previous = now;
    // The noise evolves slowly. Limit GPU draws to thirty frames per second.
    if (now - previous >= 1000 / 30) {
      seconds += (now - previous) / 1000;
      previous = now;
      draw();
    }
    animation = requestAnimationFrame(tick);
  }
  function sync() {
    cancelAnimationFrame(animation);
    previous = null;
    const label = paused ? "Play background animation" : "Pause background animation";
    control.setAttribute("aria-label", label);
    control.title = label;
    control.toggleAttribute("data-paused", paused);
    if (visible && !paused && !document.hidden && !gl.isContextLost())
      animation = requestAnimationFrame(tick);
  }
  canvas.addEventListener("webglcontextlost", () => {
    cancelAnimationFrame(animation);
    canvas.hidden = true;
    control.hidden = true;
  });
  control.addEventListener("click", () => {
    paused = !paused;
    sync();
  });
  preference.addEventListener("change", () => {
    paused = preference.matches;
    sync();
  });
  document.addEventListener("visibilitychange", sync);
  new ResizeObserver(resize).observe(field);
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  }).observe(field);
  resize();
  canvas.hidden = false;
  control.hidden = false;
  sync();
})();
