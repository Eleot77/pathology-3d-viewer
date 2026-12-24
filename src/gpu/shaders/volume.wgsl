// 三维视图：每个像素发出一条光线，沿途取样并从前往后累积颜色。

// 颜色 → 光密度 → 两种染料的浓度（颜色反卷积）
fn unmix(rgb: vec3f) -> vec2f {
  let od = -log(max(rgb, vec3f(1.0 / 255.0)));
  return max(vec2f(dot(od, HEMATOXYLIN_DUAL), dot(od, EOSIN_DUAL)), vec2f(0.0));
}

// 包围盒表面上的点离棱有多近：到三对面的距离里，第二小的那个接近 0 就在棱上。
fn boxEdge(p: vec3f, width: f32) -> f32 {
  let d = min(p, u.extent.xyz - p);
  let lo = min(d.x, min(d.y, d.z));
  let hi = max(d.x, max(d.y, d.z));
  return 1.0 - smoothstep(width * 0.5, width * 1.5, d.x + d.y + d.z - lo - hi);
}

// 用密度的变化方向当作表面法向，光源放在相机位置。
fn headlight(p: vec3f, here: f32, l: u32, rd: vec3f) -> f32 {
  let h = u.levels[l].spacing.xyz;
  let g = vec3f(
    sampleVolume(p + vec3f(h.x, 0.0, 0.0), l).rgba.a - here,
    sampleVolume(p + vec3f(0.0, h.y, 0.0), l).rgba.a - here,
    sampleVolume(p + vec3f(0.0, 0.0, h.z), l).rgba.a - here) / h;
  let stretch = vec3f(1.0, 1.0, u.camForward.w);
  let n = g / stretch;
  let len = length(n);
  if (len < 1e-4) { return 1.0; }
  return 0.45 + 0.75 * abs(dot(n / len, normalize(rd * stretch)));
}

// 从 p 沿 rd 走多远才离开空白。更粗的层也是空白时，一次能跳得更远。
fn emptyExit(p: vec3f, rd: vec3f, start: u32) -> f32 {
  var l = start;
  for (var i = 0; i < 3 && l + 1u < u32(u.extent.w); i++) {
    let next = u.levels[l + 1u];
    let b = min(vec3u(max(p, vec3f(0.0)) / next.spacing.xyz / BRICK), next.bricks.xyz - 1u);
    if ((pageTable[next.bricks.w + b.x + next.bricks.x * (b.y + next.bricks.y * b.z)] >> 30u) != 1u) { break; }
    l++;
  }
  let size = u.levels[l].spacing.xyz * BRICK;
  let lo = floor(p / size) * size;
  let edge = select(lo, lo + size, rd > vec3f(0.0));
  let d = (edge - p) / rd;
  return max(min(d.x, min(d.y, d.z)), 0.0);
}

fn stepFor(l: u32, shortest: f32) -> f32 {
  let s = u.levels[l].spacing.xyz;
  return max(min(s.x, min(s.y, s.z)) * u.options.y, shortest);
}

@fragment fn volumeFragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let ndc = vec2f(pixel.x / u.viewport.x * 2.0 - 1.0, 1.0 - pixel.y / u.viewport.y * 2.0);
  let stretch = vec3f(1.0, 1.0, u.camForward.w);
  let ro = u.camPos.xyz;
  var rd = normalize((u.camForward.xyz + ndc.x * u.camRight.xyz + ndc.y * u.camUp.xyz) / stretch);
  rd = select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));

  // 光线与包围盒求交
  let a = -ro / rd;
  let b = (u.extent.xyz - ro) / rd;
  let nearT = min(a, b);
  let farT = max(a, b);
  let boxIn = max(nearT.x, max(nearT.y, nearT.z));
  let boxOut = min(farT.x, min(farT.y, farT.z));
  if (boxOut <= max(boxIn, 0.0)) { return vec4f(BACKGROUND, 1.0); }

  let pixelAngle = u.camPos.w;
  var t0 = max(boxIn, 0.0);
  var t1 = boxOut;

  // 切面剖开：只保留 dot(n,p) >= d 的一半
  let facing = dot(u.plane.xyz, rd);
  let cutT = (u.plane.w - dot(u.plane.xyz, ro)) / select(facing, 1e-6, abs(facing) < 1e-6);
  let cutInside = cutT > t0 && cutT < boxOut;
  let clipping = u.options.x > 0.5;
  if (clipping) {
    if (facing > 0.0) { t0 = max(t0, cutT); } else { t1 = min(t1, cutT); }
  }

  var color = vec3f(0.0);
  var alpha = 0.0;

  // 包围盒靠近相机一侧的棱
  if (boxIn > 0.0) {
    let e = boxEdge(ro + rd * boxIn, boxIn * pixelAngle) * 0.35;
    color = vec3f(0.75) * e;
    alpha = e;
  }

  // 剖面：直接显示切片原色，不受透明度影响
  let cutP = ro + rd * cutT;
  let cutWidth = cutT * pixelAngle;
  var outline = 0.0;
  if (cutInside) {
    let d = min(cutP, u.extent.xyz - cutP);
    outline = 1.0 - smoothstep(cutWidth, cutWidth * 2.0, min(d.x, min(d.y, d.z)));
    if (clipping && facing > 0.0) {
      let s = sampleVolume(cutP, levelFor(cutWidth, 0.0));
      if (reports(pixel)) { request(cutP, levelFor(cutWidth, 0.0), false); }
      var face = s.rgba.rgb;
      var cover = smoothstep(u.appearance.w * 1.5, u.appearance.w * 5.0, s.rgba.a);
      if (u.options.z > 0.5) {
        face = brickOverlay(face, cutP, s.level, cutWidth);
        cover = max(cover, 0.35);
      }
      face = mix(face, ACCENT, outline);
      cover = max(cover, outline);
      color += (1.0 - alpha) * cover * face;
      alpha += (1.0 - alpha) * cover;
    }
  }

  // 每像素错开起点，把取样间隔造成的条带变成不显眼的细噪点
  let jitter = fract(52.9829189 * fract(dot(pixel.xy, vec2f(0.06711056, 0.00583715))));
  let shortest = (t1 - t0) / 2500.0;
  var t = t0;
  var first = true;
  let reporting = reports(pixel);
  for (var i = 0; i < 2600 && t < t1 && alpha < 0.985; i++) {
    let footprint = t * pixelAngle;
    let wanted = levelFor(footprint, u.options.w);
    if (first) { t += jitter * stepFor(wanted, shortest); first = false; }
    let p = ro + rd * t;
    let s = sampleVolume(p, wanted);
    // 步长跟随实际取到的层：细块还没加载时，粗数据不需要密集取样
    let dt = stepFor(s.level, shortest);
    if (reporting) { request(p, wanted, false); }
    if (s.empty && u.feedback.w > 0.5) {
      // 整块空白：直接走到块的出口。取步长的整数倍，保持错开的起点，不产生条带
      t += max(ceil(emptyExit(p, rd, s.level) / dt), 1.0) * dt;
      continue;
    }
    if (s.rgba.a > u.appearance.w) {
      let stains = unmix(s.rgba.rgb);
      // Beer–Lambert：不透明度取决于走过的距离，所以改步长不会改变画面浓淡
      let sigma = dot(stains, u.appearance.xy);
      let opacity = 1.0 - exp(-sigma * dt);
      if (opacity > 0.002) {
        var c = s.rgba.rgb;
        if (u.appearance.z > 0.5 && opacity > 0.02) { c *= headlight(p, s.rgba.a, s.level, rd); }
        if (u.options.z > 0.5) { c = mix(c, levelTint(s.level), 0.45); }
        color += (1.0 - alpha) * opacity * c;
        alpha += (1.0 - alpha) * opacity;
      }
    }
    t += dt;
  }

  // 身后的切面轮廓、包围盒远侧的棱、背景
  var behind = mix(BACKGROUND, vec3f(0.75), boxEdge(ro + rd * boxOut, boxOut * pixelAngle) * 0.3);
  if (!(clipping && facing > 0.0)) { behind = mix(behind, ACCENT, outline); }
  return vec4f(color + (1.0 - alpha) * behind, 1.0);
}
