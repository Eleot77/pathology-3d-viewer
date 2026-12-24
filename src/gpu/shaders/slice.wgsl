// 切面视图：像素直接换算成平面上的物理坐标，再取样一次。
@fragment fn sliceFragment(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  let perPixel = u.sliceCenter.w;
  let offset = (pixel.xy - u.viewport.zw * 0.5) * perPixel;
  let p = u.sliceCenter.xyz + u.sliceU.xyz * offset.x + u.sliceV.xyz * offset.y;
  if (any(p < vec3f(0.0)) || any(p > u.extent.xyz)) { return vec4f(BACKGROUND, 1.0); }
  let wanted = levelFor(perPixel, 0.0);
  let s = sampleVolume(p, wanted);
  if (reports(pixel)) {
    request(p, wanted, false);
    // 预取切面前后各半块厚的位置：拖动深度时，接下来就会用到
    let ahead = dot(abs(u.plane.xyz), u.levels[wanted].spacing.xyz) * BRICK * 0.5;
    for (var side = -1.0; side < 2.0; side += 2.0) {
      let q = p + u.plane.xyz * ahead * side;
      if (all(q >= vec3f(0.0)) && all(q <= u.extent.xyz)) { request(q, wanted, true); }
    }
  }
  if (!s.found) { return vec4f(0.16, 0.165, 0.18, 1.0); }
  var c = s.rgba.rgb;
  if (u.options.z > 0.5) { c = brickOverlay(c, p, s.level, perPixel); }
  return vec4f(c, 1.0);
}
