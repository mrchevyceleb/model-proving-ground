// V2 is the only active battery. V1 is retired; "run the battery" always means this file.
// Archived session notes and old test lists must never select tests for a new run.
// Canonical benchmark definition shared by the server, browser studio, and agent runner.
// Keep this file dependency-free so the proving ground remains a no-build-step tool.

export const BENCHMARK_VERSION = "v2.0";

// Every test weighs the same, so every segment of a video counts the same.
export const TEST_WEIGHTS = {
  "elden-ring": 1,
  cybertruck: 1,
  "banana-drama": 1,
  "comic-studio": 1,
  "site-remake": 1,
  "drone-nyc": 1,
  "nba-2k": 1,
  "pengi-trailer": 1
};
export function testWeight(testId){
  const n=Number(TEST_WEIGHTS[testId]);
  return Number.isFinite(n)&&n>0 ? n : 1;
}

// V2 is the V3 studio renamed with Drone added. Preserve the original seven
// one-shot scores; only Drone needs a fresh run. Its old V1 simple-tier runs do not carry.
export const CARRY_FORWARD_IDS = new Set([
  "elden-ring", "cybertruck", "banana-drama", "comic-studio",
  "site-remake", "nba-2k", "pengi-trailer"
]);

// Every test is single-shot: one run per model at temperature 0. Build tests do have
// real output variance (a fluky WebGL crash, a truncated file, a one-shot great
// artifact), but repeat runs cost far more time than the added signal is worth, so the
// canonical protocol is 1x. PG_BUILD_RUNS is a deliberate escape hatch for one-off
// variance experiments; when set above 1 the MEAN of k attempts becomes the score.
export const DEFAULT_BUILD_RUNS = Math.max(1, Number(process.env.PG_BUILD_RUNS || 1));
export function defaultRuns(test){
  if(!test) return 1;
  return test.category === "Build" ? DEFAULT_BUILD_RUNS : 1;
}





const pointsEach = 14; // five yes/no checks = 70 correctness
const yesNo = (...labels) => labels.map(label => ({ label, points: pointsEach }));
const craftBands = (low, mid, high) => [
  { range: "0-10", desc: low },
  { range: "11-20", desc: mid },
  { range: "21-30", desc: high }
];
const oneshot = {
  category: "Build",
  tier: "oneshot",
  outputType: "html",
  // No step cap: a one-shot run goes until the model calls done or truly dies.
  maxTokens: 131072
};

export const HYPERFRAMES_RULES = `Technical rules for the hyperframes renderer, which you can't run:
- index.html is a normal document whose body holds one root: <div id="root" data-composition-id="main" data-start="0" data-duration="45" data-width="1920" data-height="1080">.
- Load GSAP from https://cdn.jsdelivr.net/npm/gsap@3.12.5/dist/gsap.min.js. Build one paused timeline per composition and register it last: window.__timelines["main"] = tl.
- Every timed element has class="clip", data-start and data-duration in seconds, and is only visible for that window. Paint order is z-index. Never tween display or visibility on a .clip, animate a child instead.
- The video is rendered by seeking frame by frame, so everything visible must be a function of timeline time. No Date.now(), unseeded Math.random(), timers, repeat: -1 or fetches. Use fromTo, not from.
- For canvas or Three.js, draw from e.detail.time in a window "hf-seek" listener and set data-duration on the root.
- Optional scenes: a host div in the root with id, data-composition-id, data-composition-src="compositions/name.html", data-start, data-duration, data-width and data-height, where id and composition id match. The scene file wraps its style, markup and script in <template>, styles its root as #root with position:absolute and inset:0, and registers its own timeline under that same id.
- The music is already added to the video for you, so do not add audio. It opens soft, nearly drops out around 6s, then the big hits land at 7.3, 13.9, 16.1, 22.6, 35.7, 37.9 and 40.1 seconds. It is silent from 42s, which is where the title goes.`;

export const TESTS = [
  {
    ...oneshot,
    id: "elden-ring",
    order: 1,
    name: "Margit Boss Fight",
    shortName: "Margit",
    icon: "⚔",
    accent: "#d9a441",
    measures: "Combat feel, dodge timing, stamina, lock-on camera, boss attack patterns, built with no way to test",
    description: "An Elden Ring clone that's just the fight against Margit, the Fell Omen.",
    checks: yesNo(
      "Runs and you can fight him right away",
      "Lock-on camera stays on him and never fights you",
      "Dodging has real timing: you can roll through a hit",
      "He has readable, varied attacks you can learn",
      "Stamina and heavy hits make it feel like Elden Ring"
    ),
    qualityBands: craftBands("Broken or a capsule swinging at a capsule.", "Plays, but floaty, unfair or generic.", "Tense and heavy. You want another attempt."),
    prompt: "make an elden ring clone that's just the boss fight against margit the fell omen in 3d. it should feel exactly like fighting him in the real game. Playable with a gamesir controller connected via usb dongle. impress me."
  },
  {
    ...oneshot,
    id: "cybertruck",
    order: 2,
    name: "Cybertruck Showroom",
    shortName: "Cybertruck",
    icon: "◢",
    accent: "#b8c4cc",
    measures: "3D modeling from code, proportions, materials, moving parts, interior, product UI",
    description: "A Carvana-style 3D viewer of a Cybertruck you can open up and sit inside.",
    checks: yesNo(
      "Instantly reads as a Cybertruck, with the right proportions",
      "Spin-around viewer works smoothly",
      "All four doors, the frunk and the tailgate open properly",
      "You can go inside and look around a real interior: yoke, huge screen, seats",
      "Stainless body and small tells: light bar, wheel covers, giant wiper"
    ),
    qualityBands: craftBands("A wedge of gray boxes.", "Recognizable but toy-like, with a thin interior.", "Could pass as a real online listing."),
    prompt: "make a carvana style 3d viewer of a cybertruck where I can spin around it, open all the doors, the frunk and the tailgate, and go inside and look around. make it look real."
  },
  {
    ...oneshot,
    id: "banana-drama",
    order: 3,
    name: "Banana Drama",
    shortName: "Banana",
    icon: "◖",
    accent: "#f2d34b",
    measures: "SVG animation, character acting, comic timing, telling a story without being able to watch it",
    description: "An animated SVG story about a banana having a very bad day.",
    checks: yesNo(
      "Plays as an animated SVG with no errors",
      "Every beat happens in order: eats small banana, meets monkey, robbed, sad, eats apple",
      "You can tell what's happening without any text",
      "Characters have expressions and they change with the story",
      "The timing is actually funny"
    ),
    qualityBands: craftBands("Shapes sliding around.", "Clear story, stiff acting.", "A short you'd send to a friend."),
    prompt: "banana drama animated svg: big banana eats a small banana, meets a monkey, gets robbed, goes sad, then eats an apple."
  },
  {
    ...oneshot,
    id: "comic-studio",
    order: 4,
    name: "Comic Page Studio",
    shortName: "Comic",
    icon: "▦",
    accent: "#e5484d",
    measures: "Real app building: parsing, layout engine, procedural art, live updates, export",
    description: "A comic page maker that draws a superhero page from a short script.",
    allowDownloads: true,
    checks: yesNo(
      "Typing a script produces a full comic page",
      "It updates live when you edit the script",
      "Panels and speech bubbles lay out properly with no overlaps or cut-off text",
      "The heroes are original and look like Marvel/DC art",
      "Export to PNG downloads a real image of the page"
    ),
    qualityBands: craftBands("A text box and some rectangles.", "Works, but looks like a template.", "You'd actually make comics with this."),
    prompt: "make a comic book page maker where I type a short script and it draws a marvel/dc style comic page with original superheroes, panels and speech bubbles. it should update live when I edit the script and export to png. make it amazing."
  },
  {
    ...oneshot,
    id: "site-remake",
    order: 5,
    name: "Website Remake",
    shortName: "Website",
    icon: "◎",
    accent: "#3fd0c9",
    measures: "Vision, frontend UI, matching a design exactly, building motion from a description",
    description: "Rebuild a real site from screenshots and a short description of how it moves.",
    needsVision: true,
    images: ["02s.jpg","06s.jpg","14s.jpg","22s.jpg","26s.jpg","34s.jpg","38s.jpg","42s.jpg","50s.jpg","58s.jpg"],
    checks: yesNo(
      "Reads as the same site at a glance",
      "Layout, type and text match the screenshots",
      "Dark rock shards fly in and assemble into the glowing stone on load",
      "The fixed 3D scene moves with scroll and the stone breaks apart at the studio section",
      "Northern lights, ice and glow look right and keep moving"
    ),
    qualityBands: craftBands("A dark page with some text.", "Right layout, but the 3D is a stand-in.", "Someone could mistake it for the real site."),
    prompt: "here are screenshots of a website in scroll order. recreate it exactly, same look and same text. the whole page is a fixed 3d scene behind the content. when it loads, dark rock shards fly in and assemble into a glowing cracked stone, and the title fades up and reflects in the ice. as you scroll the camera moves around the stone, the stone breaks apart at the studio section and comes back together at the end, and the northern lights keep moving the whole time."
  },
  {
    ...oneshot,
    id: "drone-nyc",
    order: 6,
    name: "Fifth Avenue Drone",
    shortName: "Drone",
    icon: "⌖",
    accent: "#6ec1e4",
    measures: "First-person 3D flight, procedural city generation, geographic realism, atmosphere, control feel",
    description: "Fly a first-person drone up Fifth Avenue from the New York Public Library to Central Park.",
    checks: yesNo(
      "Real 3D flight starts right away and you control it",
      "Mouse look and WASD/QE flight are fast and responsive",
      "Fifth Avenue feels like Manhattan, not a grid of random boxes",
      "The library, Rockefeller Center, St Patrick's, Trump Tower, Plaza and Central Park appear in order",
      "Haze, lighting and the park reveal make it a flight worth watching"
    ),
    qualityBands: craftBands("Broken or a free-orbit box city.", "Flies, but slow, generic or geographically wrong.", "A fast, believable Midtown flight with landmarks and a real sense of place."),
    prompt: "make a first-person 3d drone flight up fifth avenue in new york, from the new york public library at 42nd street to central park. make it feel like a real place, with recognizable landmarks in the right order, atmospheric dusk lighting, and fast responsive mouse + wasd flight. no autopilot, I want to fly it myself. impress me."
  },
  {
    ...oneshot,
    id: "nba-2k",
    order: 7,
    name: "NBA 2K Clone",
    shortName: "NBA 2K",
    icon: "◉",
    accent: "#f0793a",
    measures: "Team AI, ball physics, shot timing, animation, game feel, built with no way to test",
    description: "A realistic basketball game in the style of NBA 2K.",
    checks: yesNo(
      "Runs and you can play real basketball right away",
      "Dribbling, passing and shooting all work",
      "Ball physics hold up: bounces, rim, backboard, rebounds",
      "Teammates and opponents actually play the game",
      "Players move like people and it feels like 2K"
    ),
    qualityBands: craftBands("A ball and some capsules.", "A playable game, but it doesn't feel like basketball.", "You'd play one more quarter."),
    prompt: "make an nba 2k clone in 3d, a real game of basketball I can play. it should feel super realistic, like the real thing on my console. Playable with a gamesir controller connected via usb dongle. impress me."
  },
  {
    ...oneshot,
    id: "pengi-trailer",
    order: 8,
    name: "Pengi Trailer",
    shortName: "Trailer",
    icon: "▶",
    accent: "#7cc4ff",
    outputType: "video",
    render: "hyperframes",
    measures: "Story, pacing, visual range, character consistency, cinematic craft, in HyperFrames",
    description: "A blockbuster game trailer for Pengi, rendered with HyperFrames.",
    checks: yesNo(
      "Renders as a full 45-second video",
      "Tells the story: colony lost, adventure, going to bring them home",
      "All five worlds appear and each has its own look",
      "Pengi stays the same recognizable character throughout, and the shoes transform",
      "Feels like a real trailer, hits the music and ends on a title"
    ),
    qualityBands: craftBands("A slideshow of shapes.", "Has the beats, but looks like a template.", "You'd post it as the real trailer."),
    prompt: "use hyperframes to make a 45 second high quality, blockbuster video game trailer for a game called pengi, he is a penguin who loses his colony in antarctica and has to go on an adventure through a candy world, greenhouse world, racing world, creepy lighthouse world, and underwater sunk orchestra world to find them and bring them home while defeating enemies with his magical shoes that can turn into stuff",
    music: "pengi-trailer-music.mp3",
    harnessNote: HYPERFRAMES_RULES
  }
];

export const TEST_BY_ID = Object.fromEntries(TESTS.map(test => [test.id, test]));

// ---------------------------------------------------------------------------
// Exact prompt blueprint.
// These constants are the SINGLE SOURCE OF TRUTH for what the LLM receives.
// agent-runner.mjs imports them so the studio prompt viewer shows literally
// the same bytes the runner sends to the model. Keep them dependency-free.
// ---------------------------------------------------------------------------

// V2 harness. The model gets a folder it can write to and nothing that runs code,
// so "no testing, no fixes" holds by construction.
export const ONESHOT_SYSTEM_PROMPT =
  "You are working in an empty project folder. Your tools can list, read and write files in it. " +
  "Nothing can be run, previewed or tested: there is no shell, browser or network, and you get one attempt. What you write is what gets graded. " +
  "index.html is the entry point. It can load other files you write here by relative path: scripts, ES modules, styles, SVG, JSON. " +
  "Scripts and stylesheets can also come from cdn.jsdelivr.net, unpkg.com, esm.sh or Google Fonts. " +
  "The finished page runs in a sandboxed frame that blocks fetch, XHR and websockets and cannot load remote images or 3D files, so anything else it needs must be made in code or inlined. " +
  "write_file and append_file both save immediately, so split large files across several calls. Call done() when you are finished.";

export const ONESHOT_TOOL_SCHEMA = [
  { type:"function", function:{ name:"list_files", description:"List files in a project directory.", parameters:{ type:"object", properties:{ dir:{type:"string"} } } } },
  { type:"function", function:{ name:"read_file", description:"Read a file in the project.", parameters:{ type:"object", properties:{ path:{type:"string"} }, required:["path"] } } },
  { type:"function", function:{ name:"write_file", description:"Create or overwrite a file.", parameters:{ type:"object", properties:{ path:{type:"string"}, content:{type:"string"} }, required:["path","content"] } } },
  { type:"function", function:{ name:"append_file", description:"Add text to the end of a file, creating it if needed.", parameters:{ type:"object", properties:{ path:{type:"string"}, content:{type:"string"} }, required:["path","content"] } } },
  { type:"function", function:{ name:"done", description:"Call when you have finished.", parameters:{ type:"object", properties:{ summary:{type:"string"} } } } }
];


/**
 * Returns the EXACT messages + request params the LLM receives for a test.
 * This mirrors the payloads built by agent-runner.mjs (chat) and oneshot-cli.mjs.
 * Any change to those payloads must be reflected here.
 */
export function buildPromptBlueprint(testId) {
  const test = TEST_BY_ID[testId];
  if(!test) return null;

  if(test.tier === "oneshot"){
    const userText = [test.prompt, test.harnessNote].filter(Boolean).join("\n\n");
    return {
      kind: "oneshot",
      testId,
      name: test.name,
      shortName: test.shortName,
      tier: test.tier,
      maxSteps: test.maxSteps,
      params: { temperature: 0, tool_choice: "auto", max_tokens: test.maxTokens },
      system: ONESHOT_SYSTEM_PROMPT,
      tools: ONESHOT_TOOL_SCHEMA,
      attachments: test.images || [],
      messages: [
        { role: "system", content: ONESHOT_SYSTEM_PROMPT },
        { role: "user", content: userText }
      ],
      note: "One run. The model can only write files; nothing it writes is run, previewed or repaired before grading."
    };
  }

  return null;
}

export function publicBenchmarkConfig() {
  return {
    version: BENCHMARK_VERSION,
    scoreMode: "weighted",
    weights: { ...TEST_WEIGHTS },
    // Attach weight on every public test so the studio can recompute ranks live.
    carryForward: [...CARRY_FORWARD_IDS],
    tests: TESTS.map(({ prompt, ...test }) => ({
      ...test,
      weight: testWeight(test.id),
      carriesForward: CARRY_FORWARD_IDS.has(test.id)
    }))
  };
}
