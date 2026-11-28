export const opaqueVertex = `#version 300 es
layout(location=0) in vec3 p;
layout(location=1) in vec3 n;
layout(location=2) in vec4 material;
uniform mat4 vp;
uniform vec3 offset;
uniform float size;
out vec3 world;
out vec3 normal;
out vec4 surface;
void main() {
  world = p * size + offset;
  normal = n;
  surface = material;
  gl_Position = vp * vec4(world, 1.);
}`;

const studio = `
vec3 environment(vec3 r) {
  vec3 color = mix(vec3(.087,.115,.12), vec3(.25,.34,.35), smoothstep(-.40,.90,r.y));
  float longLight = exp(-abs(r.y-.57)*27.) * smoothstep(-.35,-.12,r.x) * (1.-smoothstep(.44,.76,r.x));
  float strip = exp(-abs(r.x+.58)*33.) * smoothstep(-.28,.02,r.y) * (1.-smoothstep(.56,.81,r.y));
  float rim = exp(-abs(r.x-.71)*42.) * smoothstep(.05,.30,r.y);
  return color + longLight*vec3(.92,1.,1.) + strip*vec3(.72,.96,.90) + rim*vec3(.81,.74,.62);
}
float grid(vec2 p, float scale) {
  vec2 q = p/scale;
  vec2 d = abs(fract(q-.5)-.5)/max(fwidth(q),vec2(.0001));
  return 1.-min(min(d.x,d.y),1.);
}`;

export const opaqueFragment = `#version 300 es
precision highp float;
in vec3 world;
in vec3 normal;
in vec4 surface;
uniform vec3 eye;
uniform float panelWidth;
out vec4 outColor;
${studio}
void main() {
  vec3 n = normalize(normal);
  vec3 v = normalize(eye-world);
  vec3 key = normalize(vec3(-.68,.94,.55));
  vec3 fill = normalize(vec3(.49,.62,-.67));
  float light = .54 + .30*max(dot(n,key),0.) + .23*max(dot(n,fill),0.);
  vec3 color = surface.rgb*light;
  if(surface.a > .5 && surface.a < 1.5) {
    float centerLight = exp(-dot(world.xz*vec2(.80,.75),world.xz*vec2(.80,.75)));
    float major = grid(world.xz,.25);
    float minor = grid(world.xz,.05);
    float shadow = exp(-abs(world.z+.10)*9.) * (1.-smoothstep(panelWidth*.37,panelWidth*.74,abs(world.x)));
    vec2 foot = vec2(abs(world.x)-panelWidth*.5,world.z+.025);
    float anchors = exp(-20.*length(foot));
    color = vec3(.080,.106,.111) + centerLight*vec3(.073,.096,.098);
    color += (minor*.065 + major*.14)*centerLight*vec3(.43,.57,.56);
    color *= 1.-.28*shadow-.35*anchors;
    float strip = (1.-smoothstep(.002,.009,abs(world.z-.48))) * (1.-smoothstep(.65,.71,abs(world.x)));
    float tick = (1.-min(abs(fract(world.x/.05+.5)-.5)/.04,1.)) * strip;
    color += tick*vec3(.17,.26,.25);
  } else if (surface.a > 1.5 && surface.a < 2.5) {
    float glow = exp(-2.0 * (world.x*world.x + (world.y-.70)*(world.y-.70)));
    color = vec3(.054,.071,.076) + vec3(.075,.10,.104)*glow;
    color += (1.-min(abs(fract(world.x/.44+.5)-.5)/.012,1.)) * .016;
    color += (1.-smoothstep(0.,.003,abs(world.y-.83))) * vec3(.040,.059,.058);
  } else if (surface.a > 2.5) {
    vec3 ref = environment(reflect(-v,n));
    float bright = pow(max(dot(n,normalize(key+v)),0.),52.);
    float spec = surface.a > 3.5 ? .82 : .42;
    color = surface.rgb*(.36+.44*light) + ref*spec + bright*vec3(.60,.65,.64);
    if (surface.a > 3.5) color *= .97 + .03*sin(world.y*800.);
  }
  outColor = vec4(clamp(color,0.,1.),1.);
}`;

export const glassVertex = `#version 300 es
layout(location=0) in vec3 p;
layout(location=1) in vec3 n;
layout(location=2) in vec3 diagnostic;
uniform mat4 vp;
centroid out vec3 world;
out vec3 normal;
out vec3 values;
void main() {
  world = p;
  normal = n;
  values = diagnostic;
  gl_Position = vp * vec4(p,1.);
}`;

export const glassFragment = `#version 300 es
precision highp float;
centroid in vec3 world;
in vec3 normal;
in vec3 values;
uniform vec3 eye;
uniform mat4 vp;
uniform sampler2D scene;
uniform highp sampler2D sceneDepth;
uniform float thickness;
uniform int mode;
uniform int fullStack;
out vec4 outColor;
${studio}
vec3 heat(float x) {
  vec3 dark=vec3(.085,.155,.24), mid=vec3(.16,.63,.62), hot=vec3(1.,.39,.16);
  return x<.5?mix(dark,mid,x*2.):mix(mid,hot,(x-.5)*2.);
}
void main() {
  // On an almost edge-on fracture wall the pixel centre may lie outside the
  // multisample coverage. Take the depth at a covered point of the wall.
  vec4 hit = vp * vec4(world,1.);
  if(.5*hit.z/hit.w+.5 > texelFetch(sceneDepth,ivec2(gl_FragCoord.xy),0).r+.000004) discard;
  vec3 n = normalize(gl_FrontFacing ? normal : -normal);
  vec3 v = normalize(eye-world);
  if(dot(n,v)<0.) n=-n;
  float cosine = clamp(dot(v,n),.015,1.);
  float light = .63+.37*max(dot(n, normalize(vec3(-.56,.64,.72))),0.);
  bool polymer = values.z > 1.5;
  if (polymer && (mode != 0 || fullStack == 0)) {
    outColor = vec4(vec3(.22,.47,.43)*light,1.);
  } else if (mode == 1) {
    outColor = vec4(heat(clamp(values.x/90.,0.,1.))*light,1.);
  } else if (mode == 2) {
    outColor = vec4(vec3(.095,.19,.20)*light + values.z*vec3(.09,.16,.17),1.);
  } else if (mode == 3) {
    vec3 hue = .60+.31*cos(vec3(0.,2.094,4.188)+values.y*6.283);
    outColor = vec4(hue*(.69+.30*light),1.);
  } else {
    float ior = polymer ? 1.48 : 1.52;
    vec3 refracted = refract(-v,n,1./ior);
    float path = thickness / max(.17,dot(-refracted,n));
    vec4 displaced = vp * vec4(world + refracted*path,1.);
    vec2 sampleUv = clamp(displaced.xy / displaced.w * .5+.5,vec2(.001),vec2(.999));
    vec3 background = texture(scene,sampleUv).rgb;
    vec3 absorbed = background*exp(-path*vec3(12.4,3.4,5.9));
    float r0 = pow((1.-ior)/(1.+ior),2.);
    float fresnel = r0+(1.-r0)*pow(1.-cosine,5.);
    float twoInterfaces = 1.-pow(1.-fresnel,2.);
    vec3 reflected = environment(reflect(-v,n));
    vec3 color = mix(absorbed,reflected,twoInterfaces);
    color += vec3(.018,.035,.033)*(1.-.4*cosine);
    if (!polymer) color = mix(color, max(color*.61,vec3(.15,.31,.28))+reflected*.11,values.z*.8);
    outColor = vec4(color,1.);
  }
}`;

export const lineVertex = `#version 300 es
layout(location=0) in vec3 p;
layout(location=1) in float kind;
uniform mat4 vp;
out float style;
void main() {
  gl_Position=vp*vec4(p,1.);
  gl_Position.z -= .000001*gl_Position.w;
  style=kind;
}`;

export const lineFragment = `#version 300 es
precision highp float;
in float style;
uniform highp sampler2D sceneDepth;
uniform int mode;
uniform int crackPass;
uniform float transmission;
out vec4 outColor;
void main() {
  if(gl_FragCoord.z > texelFetch(sceneDepth,ivec2(gl_FragCoord.xy),0).r+.000004) discard;
  if(mode==0 && (style<.5 || style>2.5)) discard;
  bool cut = style > 1.5 && style < 2.5;
  if((crackPass==1 && cut) || (crackPass==2 && !cut)) discard;
  if(mode==3 && style<.5) discard;
  if(style>1.5) outColor=mode==0 ? vec4(.76,.89,.83,.54*transmission) : vec4(.81,.96,.87,.86);
  else if(style>.5) outColor=vec4(.49,.75,.68,.72);
  else if(mode==1) outColor=vec4(.032,.08,.10,.43);
  else outColor=vec4(.47,.77,.70,.42);
}`;

export const copyVertex = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(uv * 2. - 1., 0., 1.);
}`;

export const copyFragment = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D scene;
out vec4 outColor;
void main() { outColor = texture(scene, uv); }`;
