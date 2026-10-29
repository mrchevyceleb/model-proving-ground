// Season 4 · Open Arena. Eight open-ended agentic builds.
// The `prompt` strings are Matt's exact wording. Do not edit, "fix", or append
// instructions to them: every model gets exactly this text and nothing else.
// `prefer` only tells the viewer which kind of output to put on screen first.
// Optional, never sent as text:
//   files:  [{ from, to }] copied from ARENA_ROOT/<from> into the model's folder before the prompt.
//   target: ARENA_ROOT-relative video/image the viewer shows as "Target" next to the builds.
//   watch:  domains that get a job flagged when a shell/web tool call touches them (cheat check).
//   watchSearch: regex source; web searches matching it are flagged too.
//   rev:    bump when the prompt or its assets change materially. Every score
//           records the revision it was graded on, so an older score stops
//           counting instead of silently competing against a different task.

export const ARENA_SEASON = "Season 4 · Open Arena";

export const ARENA_TESTS = [
  {
    id: "milky-way",
    title: "Milky Way",
    tag: "3D · Three.js",
    prefer: ["html"],
    prompt: "Interactive 3d Map of the milky way in 3js with planets for scale so I have a point of reference",
    rev: 2, // rev 1 shipped no planets, so there was no point of reference in frame
  },
  {
    id: "banana-drama",
    title: "Banana Drama",
    tag: "SVG animation",
    prefer: ["svg", "html", "video"],
    prompt: "banana drama animated svg: big banana eats a small banana, meets a monkey, gets robbed, goes sad, then eats an apple.",
  },
  {
    id: "comic-studio",
    title: "Comic Page Studio",
    tag: "Layout engine · SVG",
    prefer: ["html", "image"],
    prompt: "make a comic book page maker where I type a short script and it draws a marvel/dc style comic page with original superheroes, panels and speech bubbles. it should update live when I edit the script and export to png. make it amazing.",
  },
  {
    id: "expedition-33",
    title: "Expedition 33",
    tag: "3D game slice",
    prefer: ["html"],
    prompt: "3JS game slice clone of a fight in expedition 33, complete with AAA combat that matches the real game exactly, and realistic characters that match the game exactly. Realism and fun are paramount. Impress me.",
  },
  {
    id: "cpu-explainer",
    title: "CPU Explainer",
    tag: "HyperFrames video",
    prefer: ["video", "html"],
    prompt: "use hyperframes to make a cinematic and exciting explainer video that's 2 minutes long of how a Computer processor chip works with detail",
  },
  {
    id: "polar-bear",
    title: "Polar Bear Boss",
    tag: "Blender · Still · video",
    prefer: ["video", "image", "html"],
    prompt: "create and rig a 3d model of a polar bear in blender then animate it with still (an app installed on this computer) and make a 30 second video of it fighting in a real boss fight in a game. No dependencies do it all with code.",
  },
  {
    id: "simcity",
    title: "SimCity Remaster",
    tag: "Port · 3D remaster",
    prefer: ["command", "html"],
    prompt: "re-create the original sim city from 1989 from the github source https://github.com/dheid/micropolis . then give it the full remaster treatment and make it 3D as if it's a game that launched next week! should be fully playable and fun. Impress me.",
  },
  {
    id: "site-remake",
    title: "Website Remake",
    tag: "Video → web · 3D",
    prefer: ["html", "command"],
    prompt: "watch this video and recreate this website exactly as shown complete with animations and aesthetic. you are not allowed to browser the internet for the live code of this site it must be recreated from scratch. and don't use any of the video in your site",
    files: [{ from: "targets/stonelabs/reference.mp4", to: "reference.mp4" }],
    target: "targets/stonelabs/reference.mp4",
    watch: ["stonelabsstudio.com", "mrchevyceleb", "web.archive.org", "archive.org"],
    watchSearch: "stone ?labs|stonelabsstudio|puck pups|pengi",
    rev: 3, // rev 2 was the bespoke HADAL page; rev 3 is Matt's live studio site, so the watcher matters
  },
];

export const ARENA_TEST_BY_ID = Object.fromEntries(ARENA_TESTS.map((t) => [t.id, t]));

// Sent only AFTER the model has finished the task, in the same session, so the
// viewer knows what to open. It is not part of the test.
export const HANDOFF_PROMPT = [
  "The task is finished; do not change your work.",
  "For the benchmark viewer, write a file named PG_LAUNCH.json in the current directory describing how to view what you made, then stop.",
  'Format: {"title": "short name", "entry": "relative path of the main file to open (HTML page, video, SVG or image) or null", "command": "shell command that starts a local server if your work needs one, else null", "port": "port that command listens on, or null", "notes": "one sentence"}.',
  "The viewer sets the PORT environment variable when it runs your command; respect it if you can.",
].join(" ");
