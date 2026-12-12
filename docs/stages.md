# Stages and personas (`engine/pipeline/stages.yaml`)

The stage graph is data, not code. `engine/pipeline/stages.yaml` lists every
step the runner can take, in order, and the loader (`engine/pipeline/stages.ts`)
turns it into `StageDef` objects. A project can replace the bundled graph with
its own `config/reel-it/stages.yaml` (or `--pipeline-dir`) without forking the
engine.

## Stage fields

| Field | Meaning |
|---|---|
| `id` | Stable stage id (`S4a`, `S6g`, ...). Scripts and the ledger use it. |
| `kind` | `agent`, `panel`, `gate` or `tool`. |
| `persona` | Human role name shown in the portal and CLI (`Script Writer`). |
| `icon` | One emoji for that role. |
| `summary` | One plain-English sentence on what the role does. |
| `checks` | What the role checks, in plain words. Panels list one entry per member. |
| `agent` / `agents` | Agent names from the project's agents config. |
| `inputs` / `outputs` | Files the stage reads and writes. |
| `gates` / `commands` | Shell checks and tool commands. |

`persona`, `icon`, `summary` and `checks` are optional. The engine runs a graph
without them, and a project override that omits them still loads. When the
portal or CLI has no persona it falls back to the stage id, so nothing breaks.
The bundled graph supplies the defaults for the ids it defines.

## The bundled crew

| S-id | Persona | Icon | Summary | Checks |
|---|---|---|---|---|
| S2b (optional) | Researcher | 🔎 | Digs into the chosen idea to find the real mechanism behind it, using at least two independent sources. | Confirms each mechanism is backed by two independent sources; checks that the sources really say what the notes claim. |
| S4a | Story Writer | ✍️ | Turns the idea into a short prose story with a clear lesson, a turn, and the pictures the viewer will see. | Checks the story has a clear who, where, what happened and why it matters. |
| S4b | First-time Viewer | 👀 | Reads only the story, cold, and says whether a new viewer can follow it. | Checks a first-time viewer can tell who is talking, where they are, what happened and what they learned. |
| S4 | Script Writer | 📝 | Turns the story into spoken lines and simple stage directions for a short video. | Checks every line can be said aloud, fits the time, and keeps the story's meaning. |
| S5 | Review Panel (First-time Listener, Fact Checker, Engagement Editor, Continuity Editor) | 🧑‍⚖️ | Four independent reviewers read the script from different angles and must agree before it moves on. | Listener: what confused them or lost their attention. Fact Checker: every claim against the sources. Engagement Editor: whether the opening earns attention and the ending earns a share. Continuity Editor: names, props, events and timing stay consistent. |
| S6 | Scene Director | 🎬 | Plans each scene's background, layout, props and camera move so the pictures carry the story. | Checks every scene can be drawn with the available backgrounds, props and layouts. |
| S6g | Layout Checker | 📐 | Runs the mechanical layout checks so nothing overlaps, falls off screen or uses a missing prop. | Checks the scene plan against the renderer's props, bounds and overlap rules. |
| S7 | Prop Artist | 🎨 | Draws the new prop or character asset a scene needs when the existing set is not enough. | Checks the asset matches the scene plan and sits correctly in the drawn world. |
| S8 | Voice Director | 🎙️ | Casts a voice for each speaker and plans how every line should sound. | Checks each speaker has one clear voice and the plan asks for exactly one voice run. |
| S9 | Voice Actor | 🗣️ | Performs every spoken line in the planned voices and records the voice track. | Checks every line was performed and the timing file matches the script. |
| S9g | Voice Checker | 🎧 | Confirms the voice track and timing file are present and usable before the mix. | Checks the voice track and timing file exist and are not empty. |
| S10 | Sound Mixer | 🎚️ | Balances voice, music and effects into one clean soundtrack at a steady loudness. | Checks the voice stays clear, the music sits under it and the final level matches the target. |
| S11 | Animator | 🎞️ | Builds the animated video from the scene plan, props and soundtrack. | Checks the video and contact sheet render and the scenes keep their continuity. |
| S12 | Final Reviewer | 🧐 | Watches the finished video as a viewer and decides whether it is ready to publish. | Checks the finished video against the story, the look, the sound and the acceptance bar. |
| S12a | Cover Designer | 🖼️ | Designs and renders a cover image that makes the video easy to recognise and choose. | Checks the cover text is short, readable and clear at small size. |
| S12c | Caption Writer | 💬 | Writes the short post text that introduces the video and helps the right people find it. | Checks the post text follows the platform rules, reads naturally and carries the required lines. |
| — (after the pipeline) | Publisher | 🚀 | Approves, schedules and sends each finished video to its destinations. | Confirms approval, required files and credentials before publishing. |
| — (after the pipeline) | Analyst | 📊 | Reads performance and comments, then records what to try next. | Checks the numbers are complete enough before drawing conclusions. |

The two post-pipeline roles have no stage id or scoreboard row. They appear at
the end of the Team page so the crew is complete.

## Where the fields surface

- `pipeline status` prints the persona next to the id:
  `S4    📝 Script Writer            passed ...`
- The reel timeline, dashboard current-step pill and Models page use the
  persona as the main label; the id stays as a small grey tag and tooltip.
- `GET /api/reels/:id` carries `persona`, `icon`, `summary` and `checks` on each
  stage view.
- `GET /api/team` joins every persona with the run ledger's recommended model
  and pass rate for that stage.
