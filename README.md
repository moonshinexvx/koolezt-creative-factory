# Koolezt Creative Factory

Internal Phase 1 foundation for the Koolezt concept-to-READY video production workflow.

## Handover status (2026-12-07)

This is the current state for the agent taking over. The older sections below describe the original Phase 1 design; the app has since been rebuilt as **winner → video plans → one-click render on the VPS**.

### Where it runs
- **Live:** https://creative.printwlove.com (Cloudflare Tunnel + Cloudflare Access). The API binds to 127.0.0.1 only.
- **VPS (moved 2026-12-14):** `ssh koolezt@129.146.179.77` (host `koolezt-arm-01`, Oracle ARM, 2 CPUs, 12 GB, Ubuntu 24.04), checkout `~/apps/koolezt-creative-factory`. Creative Factory and Publisher are the only Koolezt apps here, with their own PostgreSQL 16 (database `koolezt_creative_factory`), Redis and the Cloudflare tunnel **`koolezt-apps`** (`creative` and `worker.printwlove.com` → `127.0.0.1:3100`, `publisher.printwlove.com` → `127.0.0.1:3300`). GitHub pulls use the deploy key alias `github-creative-factory`. `sudo` needs the user's password; the admin login is `koolezt-us`.
  - **Old host** `129.221.184.144` (`ssh koolezt-vps`): kept for the store front **Koolezt Art Generator (KAG)**, Koolezt OS, Store Tools, Cut Checker and Email Agent (`email.printwlove.com` stays on its tunnel). Its KCF and Publisher services are **stopped and disabled**; its copies of the code, `.env.production` and the databases were left in place as a fallback (frozen at 2026-12-14 17:55) and can be deleted after a week.
  - **The move (2026-12-14):** both databases were copied with `pg_dump`/`pg_restore` (identical, checked row by row) plus `~/data/creative-factory`; down from 17:54 to 18:00 VN. Undo: stop and disable the 4 services on the new host, enable and start them on the old one, and move the 3 hostnames back to the old tunnel (the old data is from before the move).
- **Branch:** `claude/claude-creative-provider`. It is live but **not merged to main**. The deployed commit is `58e45bc` (2026-12-06).
- **Services:** `koolezt-creative-api` and `koolezt-creative-worker` (systemd, `User=koolezt`, `EnvironmentFile=.env.production`). The worker has a drop-in `limits.conf` with `CPUQuota=150%` and `MemoryMax=1536M`. After the host move, systemd warns that the unit files "changed on disk"; `sudo systemctl daemon-reload` clears it (the limits are applied).
- **Shared server:** since the move it shares the host only with Koolezt Publisher (and Cut Checker's small `koolezt-cut-connect` helper under `koolezt-us`). Keep CPU-heavy work low priority and capped anyway; renders run at nice 19 / ionice idle, 2 threads, one at a time, and wait when load is high.
- **Offsite backup (set up 2026-12-14):** `koolezt-offsite-backup.timer` on the new host runs `~/bin/offsite-backup.sh` daily at 04:00 VN (up to 10 min later). It dumps both databases (checked with `pg_restore --list`), a Redis snapshot, and a tar of both `.env.production`, `~/secrets`, the rclone config, `~/bin` and the systemd units, to `onedrive:Backups/koolezt-apps/daily/<stamp>` (kept 30 days), and copies `~/data/creative-factory` to `.../files/creative-factory` (never deletes). Log: `~/logs/offsite-backup.log`, last line `BACKUP OK <stamp>`. The rclone OneDrive login was copied from the old host, so both hosts share it. The old host's own backup (03:30, `Backups/koolezt-oracle`) still dumps its frozen KCF/Publisher copies until they are deleted.

### Pages (current app)
- **Winners:** analyze a winning ad (upload, or import from Meta Ads read-only with `META_ADS_ACCESS_TOKEN` / `META_AD_ACCOUNT_IDS`). Claude writes the report and Creative DNA.
- **Products:** products imported from the store link (`PRODUCT_IMPORT_HOSTS`). The **"Focus for new ads"** field (`creativeNotes`) steers every new brief and script.
- **Make videos:** creative brief (choose angles) → 3–12 scripts → critic review → **Make selected videos**. Rendering is FFmpeg on the owner's PC when it is online, otherwise on the VPS (photo motion / stop motion), with an OpenAI voice and optional AI scene images (`gpt-image-2.5-flare`, low quality, 720x1280 since 2026-12-12; before: `gpt-image-2` medium, 1024x1536; `OPENAI_IMAGE_MODEL` / `OPENAI_IMAGE_QUALITY` / `OPENAI_IMAGE_SIZE` override). Each video gets a **Meta ad copy** and a **Send to Publisher** button.
- **Products: Resync also offers the store's new text (2026-12-17, branch `claude/resync-store-text`):** Resync still never changes the name, description or facts by itself, so a Shopify edit (for example a corrected material) used to never reach the ads. Now the resync also reads the store's current description and facts (the same rules as Import: list items and options are facts, care tips are restrictions, prices never) and returns them as `store`; when they differ from the saved product, the page shows **The store's text has changed**: the description now and on the store side by side, **new facts on the store** (ticked to add) and **facts no longer on the store** (ticked to remove; untick one you added yourself). **Put the ticked text in the form** fills the form; nothing is saved until **Save changes**. Briefs and scripts written before keep the old text: start a new creative brief after saving. Comparison in `apps/web/src/store-text.ts` (spacing, case and a final full stop are ignored).
- **Products: Resync from store and Delete product (2026-12-12, branch `claude/product-resync`):** **Resync from store** (next to Save changes) reads the product from the store again (`https://<first PRODUCT_IMPORT_HOSTS host>/products/<slug>.json`) and makes its store photos match the store: new and replaced mockups are downloaded (Shopify keeps the file name and changes `?v=` when an image is replaced, so a photo is matched by file and version), unchanged ones are kept without downloading, and ones taken off the store are removed. Photos the owner uploaded stay, and an uploaded main photo stays first. Name, description, facts and notes are never touched. Before this, **Import from store** only added photos with a new file name, so replaced mockups never came in. **Delete product** (owner only) hides the product everywhere and renames its slug to `<slug>-deleted-<id>`, so it can be imported again; the row stays (`products.active = false`) because old videos, winners and projects point to it. Plans that used a removed photo ask for another photo, as with **Remove**.
- **Products:** the **Make videos for this product** box is at the top of a product's page (moved there 2026-12-08), above the details and photos. Every scrolling column ends with extra space (`style.css`), so its last item can be scrolled above the Windows taskbar when the browser window reaches under it.
- **All videos:** every finished video.
- **Meta ad copy is one version (2026-12-12):** one primary text (hook line within the first 125 characters, a few feeling/benefit lines, then the call to action), one headline, a description and the button. Before, Claude wrote 3 texts and 3 headlines, but Send to Publisher could only use the first: Publisher makes a Page ad post, a post carries a single text and headline, and Ads Manager's "Use existing post" cannot add text options. Older copies with several versions show the first one and a note; **Write again** or **Edit → Save** turns them into one. Publisher still uses its own default **Shop Now** button; it does not receive the button or description from Creative Factory.
- **Ad Research (new, `/research`):** see below.
- **Breed videos (new, `/breeds`):** dog and cat breed fact videos, three per breed, with a weekly plan. Step 1 (Marketing Agent: facts and scripts) is deployed; step 2 (Creator Agent: paper art and papercut videos) is built on `claude/breed-papercut`, see below.

### Ad Research (deployed 2026-12-06)
- **Source:** Muse fills one tab per week (`Week DD-MM`) of winning **US** ads from the Meta Ad Library in Google Sheet `18g_WkfnhZR6psPFdjB5F-kzEadWjdBQDLgQ29AxnJ5I`.
  - Row 1 is `Date | DD-MM-YYYY`, then the header row.
  - Columns are read **by header name**: No., Niche, Advertiser, Product, Running since, Months running, Video length, Hook (first 3 sec), Headline, Main text, Ad copies, Landing page, Platforms, Ad link.
  - Rows without an Ad Library `id=` link are skipped.
- **Settings:** `AD_RESEARCH_SHEET_ID`, plus `GOOGLE_SERVICE_ACCOUNT_KEY_FILE=/home/koolezt/secrets/publisher-google.json`, which reuses Publisher's service account `publisher@koolezt-publisher.iam.gserviceaccount.com`. The sheet must be shared with that address (Viewer).
- **Worker cycle:**
  - The worker reads the sheet every 6 h (`AD_RESEARCH_SYNC_MS`), and the page also has **Check the sheet now**. Each ad is stored once in `ad_research_ads` (migration 0031), keyed by its library ID.
  - Next it takes a picture from the landing page's `og:image`. This is SSRF-guarded: https only, private IPs are refused, and redirects are re-checked.
  - Then **Claude** (`CLAUDE_RESEARCH_MODEL`, default `claude-sonnet-5-5`, effort low) writes the notes for each ad: why it works, an idea for the closest Koolezt product, hook lines, ad copy, and what to watch out for. That's about $0.02 per ad, one ad at a time.
- **Failures:** a failed or interrupted note is **never repeated automatically** (paid call); the **Analyze again** button re-queues it.
- **Notes that run long (fixed 2026-12-08):** structured outputs do not enforce length or item limits, and on 2026-12-06 three of 22 cards failed with "outside the allowed format" (5 reasons, and a `hook` and a `watchOut` over 260 characters). Each limit is now stated in words in the schema. Before the strict check, `fitResearchNotes` shortens note text a person reads (`hook`, `angle`, `emotion`, `audience`, `productIdea`, `watchOut`, each reason) at a sentence end, or at a word with "…", and drops extra reasons and hook lines. Ad-ready text (`headline`, `primaryText`, each hook line) is never cut: if it is too long, the card still fails.
- **Strength score:** computed locally from months running (up to 70), extra ad copies (up to 20) and video format (10).
- **Limits:** the Ad Library has no likes or shares, and there is no "still running" check because there is no API access. The Meta Ad Library API was rejected (it has no US commercial ads), and the user has no budget for spy tools. Muse can't take per-ad screenshots, so most cards show a text tile until Muse fills **Landing page**.
- **First run (2026-12-06):** 22 ads from "Week 07-12" were read and analyzed. Code: `packages/*/src/ad-research.ts`, `apps/web/src/research.tsx`, `tests/ad-research.test.ts`.

### Breed fact videos, step 1: Marketing Agent (branch `claude/breed-fact-videos`, 2026-12-08)
Engagement videos about dog and cat breeds in a papercut 3D style. A 15-second video can't hold a whole breed, so each breed gets **three videos**, each on different facts. The **Marketing Agent** finds and checks the facts and writes the three scripts. The owner approves each one. Then the **Creator Agent** (step 2, below) makes the paper art with OpenAI images and the PC records each video from a Three.js papercut page.
- **Page:** **Breed videos** (`/breeds`). Breeds live in `breed_videos` (migration 0033), once per animal, in list order (`position`).
  - **Add a list of breeds:** paste one per line. All-lowercase names are capitalized, and duplicates and non-names are reported. They are **queued** (nothing paid).
  - **Research now:** research one breed right away, or take a queued breed out of its turn.
- **Weekly plan** (`breed_video_schedule`, owner only, off until switched on): on each ISO week (UTC, Monday start), the worker starts the next `perWeek` queued breeds (1–3 in the app, 1–7 in the API). It marks them with `scheduled_week`, so a week never gets more than planned. A breed started with **Research now** does not count toward the week. **Pause the plan** stops it.
- **Research (one paid run per breed, never repeated automatically):** the worker takes one waiting breed at a time (`BREED_RESEARCH_POLL_MS`, 10 s).
  - **Call 1:** Claude with web search and web fetch.
    - Model `CLAUDE_BREED_MODEL` (default `claude-opus-5-5`), effort `CLAUDE_BREED_EFFORT` (default medium).
    - At most 10 searches and 8 page fetches.
    - It prefers breed clubs and registries (AKC, The Kennel Club, FCI, CFA, TICA), vet schools and encyclopedias, and writes notes with the URL after each claim.
    - A paused turn (`pause_turn`) is resumed up to 3 times.
  - **Call 2:** the same model, without tools and with structured output, turns the notes into 12–20 facts and 3 scripts.
    - `sourceUrls` must come from the pages the search really returned (an enum built from the search and fetch results), so a URL Claude writes from memory is impossible.
- **Fact check in code (`buildBreedFactSheet`):**
  - **VERIFIED:** Claude marks the fact AGREE *and* its sources are on two different websites (`vet.cornell.edu` and `cornell.edu` count as one).
  - **CONFLICT:** the sources disagree; both versions go in a note.
  - **ONE_SOURCE:** anything else.
  - A script line is kept only when every fact it uses is verified and no earlier script used it, so the three videos never repeat a fact.
  - A script with fewer than 2 kept lines is skipped and its reason is shown. With no script left, the run fails.
- **Scripts:**
  - Each has an angle (for example "Where they come from"), a hook with no fact claims, 3–4 one-fact lines, and an ending.
  - The ending is a follow/comment prompt, or a soft pointer to a Koolezt product when one suits the breed's owners.
  - Each is timed at 2.5 spoken words a second, aiming at about 15 s. Truth rules apply.
- **Approve:** each script has its own **Approve video N**, which records who approved it and when (inside `fact_sheet`, saved only if nobody changed the sheet in between). The breed shows **All approved** once every script is. **Research again** asks first and replaces the facts, scripts and approvals. A run cut off by a restart is marked failed, not repeated.
- **Cost:** the page shows what each run used (Claude tokens at list price, plus web searches and pages read). Expected: under $1 a breed, so about $1 a week with one breed a week.
- **Why the two-source rule:** the example page the owner sent (a-z-animals.com French Bulldog) gave the lifespan as 5, 10–12 and 10–14 years, and three different weights. Facts are rewritten in our words; no text, infographics or photos are copied from source sites.
- **The owner's list (2026-12-08):** 97 lines became 89 breeds once duplicates and other names for the same breed were merged (husky = Siberian Husky, blue heeler = Australian Cattle Dog, bull dog = English Bulldog, Doberman = Doberman Pinscher, English Mastiff = Mastiff, American Cocker Spaniel = Cocker Spaniel) and spellings fixed (Papillon, Chow Chow, Chinese Shar-Pei, Soft Coated Wheaten Terrier, Pembroke Welsh Corgi, American Pit Bull Terrier, Standard Schnauzer). Mixes such as Goldendoodle have no breed standard, so expect fewer checked facts for them.
- Code: `packages/*/src/breed-videos.ts`, `packages/providers/src/breed-research.ts`, `apps/web/src/breeds.tsx`. Tests: `tests/breed-videos.test.ts` (fake Claude, no paid calls). The Postgres store and the migration were also run against PGlite (Postgres in WebAssembly), since there is no local Postgres.

### Breed fact videos, step 2: Creator Agent (branch `claude/breed-papercut`, 2026-12-12)
Each approved script becomes a 9:16 papercut video (1080x1920, 30 fps, usually 20–28 s: the owner accepted up to 30 s; split a script if Meta prefers 15 s). The look was agreed on a French Bulldog test video ("v3").
- **What a video shows:** one pop-up paper page with a cobbled lane. Each spoken line (hook, each fact, ending) has its own spot along the lane; the camera glides from spot to spot and each spot folds up as it arrives. At every spot the breed stands as a paper cut-out in a pose (sitting, side view, happy, waving goodbye), with a paper prop for the first facts, a "?" sign on the hook and a "FOLLOW for more!" sign at the end. The caption is a paper label at the top (breed name and years in red). Voice, paper flap sounds and soft music.
- **Paper art (`breed_art`, migration 0034):** **Make paper art** (shown once a script is approved) asks OpenAI (`gpt-image-2.5-flare`, low quality, 720x1280 like the ad scene images, PNG; it was `gpt-image-2` medium 1024x1536 until 2026-12-12) for the breed in 4 poses and a prop for the first `BREED_ART_PROPS_PER_SCRIPT` (2) facts of each approved script. Every picture is a papercraft cut-out on a flat cream background, which the page cuts away. The sitting pose is drawn from words; the other 3 are drawn from the sitting picture, so they match. Props have no animals, people, text or see-through holes (holes broke the cut-out on lace). The VPS worker makes one image at a time; a failed image is not retried, and **Redo** under each picture draws it again. **Add art for newly approved videos** adds props for scripts approved later and keeps the rest.
- **Cost:** about 10 images per breed (4 poses + 2 props × 3 scripts) at about $0.01 each with GPT-Image-2.5 Flare at low quality (it was $0.04–0.06 with `gpt-image-2` medium), so **about $0.10 per breed**, plus a few cents of OpenAI voice per video. The prompts are in `packages/application/src/breed-papercut.ts`.
- **Video (`breed_clips`, migration 0034):** **Make video** on an approved script (needs the 4 poses). The VPS worker makes the voice line by line with the OpenAI voice (`BREED_VOICE_NAME`, else `OPENAI_VOICE_NAME`), measures each line, and lays them out: start at 0.4 s, 0.3 s between lines, 0.8 s after the last. It picks a track from `MUSIC_ROOT/upbeat` when there is one (the same video always gets the same track) and writes a **recipe** (lines with times, poses and props; every image, voice and music file by storage key + sha256). The video then waits for the PC. A voice cut off by a restart is failed, not made again.
- **Recorded on the PC only (no VPS fallback: the VPS has no browser and must stay light).** The PC worker (2.1.0) claims it at `POST /api/render-worker/v1/breed-jobs/claim` with capability `papercut-v1`, which it only offers when Chrome or Edge is installed (or `RENDER_WORKER_BROWSER` points to one). The claim also lists the page files (`papercut/` and three.js from `node_modules/three/build`, by checksum), so a new scene needs no new worker. The worker serves the page on 127.0.0.1, starts the browser headless with its own throwaway profile, steps the page's clock one frame at a time over the DevTools protocol (never real time, so a slow PC makes the same video), pipes the frames into FFmpeg (`h264_nvenc`, else `libx264`), then mixes the voice lines on their start times with the page's paper sounds (0.6) and music (0.15, faded). The VPS checks the upload with ffprobe (1080x1920, length, sound) before READY. A 24 s video took about 3 minutes on the Mac (CPU-only Chrome); the RTX 3060 PC should be faster.
- **Music (2026-12-12, branch `claude/breed-music`):** with no track in `MUSIC_ROOT/upbeat` (the VPS has none), the page composes its own music with the kit's `paper-music.js`: a bright felt-piano tune at 104 bpm (one of two chord progressions in one of three keys, picked by the video's seed), a harp run as each spot rises and a bell at the goodbye. No audio files, so nothing to license. It averages about -23 dB, so the PC mixes it at 0.35 (a track file at 0.15), about 16 dB under the voice. The sound mix now ends on a silent bed exactly as long as the video; before, a looped music track kept FFmpeg running forever.
- **Page:** under the approved scripts: the paper art grid (status, **Redo**), then per script **Make video**, its progress, the player and **Download MP4** (`/api/breed-clips/:id/download`).
- **The page itself:** `papercut/scene.js` (data-driven from the recipe, seeded so the same recipe always gives the same video) and `papercut/index.html`, built on the papercraft kit from `xikhar/papercraft` (MIT, `papercut/LICENSE-papercraft.txt`, copied in `papercut/lib` and `papercut/harness.js`) and three.js 0.187 (MIT). `papercut/` is left out of lint (browser code and a third-party kit).
- Code: `packages/application/src/breed-papercut.ts`, `packages/infrastructure/src/breed-papercut.ts`, `apps/api/src/breed-render-routes.ts`, `apps/render-worker/src/{papercut,breed-job}.ts`, `apps/web/src/breeds.tsx`. `OpenAISceneImageProvider` can now make an image without a reference (generations endpoint) and return PNG. Tests: `tests/breed-papercut.test.ts` (fake OpenAI, no paid calls). The Postgres stores were also run against PGlite, and the recorder made a real 23.8 s video on the Mac with the French Bulldog art.

### Breed fact videos, step 3: Autopilot (branch `claude/breed-autopilot`, 2026-12-12)
The owner asked for the breed module to run with no approvals or manual work. It makes 3 videos a week, posts them on Facebook and Instagram, and sends a notice only when something fails.
- **Switch:** **Autopilot** panel on the Breed videos page, owner only. Choose one Facebook Page and, optionally, one Instagram account from Publisher's accounts. The owner chose Pet Life: FB Koolezt Dog Cat Lovers + IG @koolezt_petmemorial. Then click **Turn on**. Turning it on also turns on the weekly plan (1 breed a week = 3 videos). Settings are in `breed_autopilot` (migration 0035).
- **What it does** (`BreedAutopilotService`, a worker timer every minute, `BREED_AUTOPILOT_POLL_MS`):
  1. The weekly plan starts the next breed on the list each ISO week (Monday 07:00 Vietnam time).
  2. It approves each script as written (actor `Autopilot`). Only facts that two websites agree on are in the scripts, so that is the quality gate.
  3. It clicks **Make paper art** once, then **Make video** for each script once the poses are ready.
  4. It sends each finished video to Publisher (`POST /api/intake/kcf-reel`) for the next free **Mon / Wed / Fri 19:00 Vietnam time**, at least an hour away, in order. Videos that pile up take later times.
  5. After the time, it reads the result from Publisher (`GET /api/intake/posts/:id`). Posts are in `breed_posts`.
- **Posting:** Publisher makes a **Creative Factory Reels** source on the first video (AI label on, owner's choice) and posts it as a normal Reel, with no approval. Turning that source off in Publisher stops posting. The caption is the hook, each fact (🐾), the ending and hashtags (`#BreedName #dogfacts #dogsofinstagram #doglovers #petlovers`), with no paid call.
- **Paid steps are still never repeated automatically.** A failed research, image or video gets a notice, and the owner clicks Redo or Make video again. When **this week's** breed fails its research, the autopilot starts the next breed on the list instead, once a week. Sending to Publisher is not paid, so it is tried again every minute.
- **Notices (failures only, each once, `breed_notices`):**
  - research failed; fewer than 3 videos for a breed;
  - an image or a video failed;
  - a video waiting for the PC for 6 hours ("Is the PC on?");
  - Publisher not answering, or not set up, or no accounts chosen;
  - a post failed, partly failed, was cancelled, or is still not up an hour after its time;
  - the breed list is empty.

  They show in the panel. They are also sent to **Telegram** when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set; notices older than 3 days are not sent. **Send a test notice** checks the set-up.
- **Telegram set-up (once):**
  1. In Telegram, message **@BotFather** → `/newbot` and copy the token.
  2. On the VPS: `read -rs T && printf 'TELEGRAM_BOT_TOKEN=%s\n' "$T" >> .env.production; unset T`.
  3. Send any message to the new bot. Then run `pnpm telegram:chat-id` in the app folder, which prints `TELEGRAM_CHAT_ID=…`, and add that line to `.env.production`.
  4. Restart the API and worker.
- **The first videos:** French Bulldog's 3 finished videos (made before the autopilot) are the first ones posted.
- **Needs:** Publisher with migration 0006 (branch `claude/breed-reels`); the PC render worker on; S3 storage, for the video link Publisher downloads.

### Idea videos (branch `claude/idea-videos`, 2026-12-15)
A page for **any video idea**, not a fixed niche: the owner types an idea ("Farm life facts: 3 fun videos for our Farm Life page", "the history of Sở Dầu, Hải Phòng"), the agent plans it, the owner edits and approves the plan, then the agent researches it and writes checked scripts, and the Creator makes papercut videos. The look was agreed on three Sở Dầu test videos made on the Mac on 2026-12-14. Ideas live in the breed tables as `species IDEA`, so the research, fact checks, approvals, paper art, voice and PC recording are the breed flow's; **the PC worker needs no update**.
- **Page:** **Idea videos** in the main menu (`/ideas`, `apps/web/src/ideas.tsx`). Type the idea (up to 2000 characters, any language) and click **Make a plan**. Breeds stay on the Breed videos page, which no longer lists ideas.
- **1. Plan (small paid call):** one Claude call without web search (`IDEA_PLAN_SYSTEM`, `ClaudeBreedResearcher.plan`, effort low): title, what it is about, audience, language, tone, 1 to 5 videos (angle + what each shows; 3 by default), 3 to 8 research questions, sources to trust, whether to look for free photos, and the voice. Statuses `PLAN_PENDING` → `PLAN_RUNNING` → `PLAN_READY`. The owner edits any field (add or remove videos, change questions), **Save plan**, or **Plan again** from an edited idea. The idea takes the plan's title.
- **2. Research (paid, after approval only):** **Approve plan and research** stores the approval and starts the usual research run (`IDEA_RESEARCH_SYSTEM`, `IDEA_SHEET_SYSTEM`): web search and fetch guided by the plan's questions and sources, notes with URLs, facts with free short topics, a fact used in a script only when two websites agree, one script per planned video in the plan's language and tone (Claude may return fewer; never more). Koolezt products may be pointed to softly in an ending, as for breeds. Research refuses an idea without an approved plan.
- **Photos (free licence only, when the plan asks):** the research notes end with up to 6 Wikimedia Commons search terms. The server searches Commons (`CommonsPhotoFinder`, `packages/providers/src/commons-photos.ts`, not a paid call) and keeps only bitmap photos at least 600 px wide whose licence, read from Commons itself, is public domain, CC0, CC BY or CC BY-SA (never NC, ND or fair use). A script line may get one of them with a caption taken only from the photo's own description and date; each photo is used once. The page shows each line's photo with its caption, author and licence, linked to Commons, before approval.
- **3. Scripts, art and videos:** the same buttons as breeds (approve each script, **Make paper art**, **Make video**, **Download MP4**). Art: a paper scene for the hook and every line without a photo (OpenAI, about $0.01 each; no people, no text, no flags); a line with a photo gets the photo in a cream paper frame with its caption and two credit lines ("Photo: author", "licence · Wikimedia Commons") printed by FFmpeg on the VPS (`apps/api/src/place-photo-frame.ts`, DejaVu fonts in `/usr/share/fonts/truetype/dejavu` or `PLACE_FRAME_FONT_DIR`; free). Art keys `prop:N:h`, `prop:N:M`, `photo:N:M`. Video: no animal or poses; each spot shows its paper scene (cut out of the cream background) or its framed photo (shown whole); "?" sign on a question hook, "?" and "FOLLOW for more!" at the end; years and big numbers bold in the captions. Voice: the plan's voice direction and language (OpenAI voice). Music: the page's own felt-piano score.
- **Never posted automatically:** the autopilot skips ideas (no approving, art, videos or posting) and the weekly plan never starts one. Download the MP4 and post it yourself (or through Publisher).
- **Licences:** a CC BY-SA photo asks that a published video carry the same licence; check before posting a video with one.
- **Needs:** migration 0036 (`breed_videos.brief`, `breed_videos.plan`, species IDEA, the PLAN_* statuses, the new art keys). API: `GET/POST /api/idea-videos`, `PUT /api/idea-videos/:id/plan`, `POST /api/idea-videos/:id/plan/approve`, `POST /api/idea-videos/:id/plan/again`; the rest uses the breed endpoints by id. The worker plans waiting ideas before researching. A plan cut off by a restart is failed ("Click Plan again"), never repeated by itself.
- Tests: `tests/idea-videos.test.ts` (fake Claude, Commons, OpenAI and voice; the real FFmpeg frame when `FFMPEG_PATH` is set). The Postgres store methods and migration 0036 were also run against PGlite.

### Video engine: motion pack, step A (branch `claude/motion-pack`, 2026-12-08)
Everything is in the shared renderer `packages/media/src/plan-video-renderer.ts`, so it renders the same on the VPS and on a future desktop worker. Plans keep their data shape; the new fields are optional, so older plans render as before (with easing).
- **Easing:** every zoom and pan starts and stops smoothly (smoothstep); stop motion keeps its even steps.
- **Camera moves:** `ZOOM_IN`, `ZOOM_OUT`, `PAN_LEFT`, `PAN_RIGHT`, plus `PAN_UP`, `PAN_DOWN` and `DRIFT` (slow diagonal glide).
- **Zoom point:** a scene's `focusX`/`focusY` (fractions of the image, 0.5/0.5 = middle) aim `ZOOM_IN`/`ZOOM_OUT` at a detail. Those zooms go to 35% instead of 12%, or the window cannot reach the detail. Claude sets the point (it sees the photos), and the owner can click the picture in the plan editor to change it.
- **Punch-in:** `punch: true` makes a quick 7% zoom-in just after the scene's transition (not in stop motion).
- **Transitions:** `CUT`, `FADE`, `WHIP`, `ZOOM`, plus `FLASH` (fadewhite), `SLIDE_UP`, `SMOOTH` (smoothleft), `CIRCLE` (circleopen), `BLUR` (hblur) and `DIP_BLACK` (fadeblack). All are checked on the VPS FFmpeg 6.1.
- **Sound:** music (0.15) ducks under the voice (`sidechaincompress`). Loudness is measured in a quick audio-only pass, then corrected to **-14 LUFS, true peak -1.5 dB** (`loudnorm` linear, resampled back to 48 kHz), and then `alimiter=limit=0.891:level=disabled`. The old `alimiter=limit=0.95` added about 0.5 dB of make-up gain. If the measurement fails or the audio is near-silent, only the limiter runs.
- **Readable captions:** `captionReadMs` (0.35 s a word + 0.3 s, at least 1.2 s). The plan editor warns when a caption is on screen for less (the first scene's caption waits for the hook, the last ends at the call to action), and the critic checks the same rule.
- **Claude:** the script instructions list the new moves, transitions, zoom point and punch. The critic also checks the edit is not overdone (at most 2 FLASH and 2 punch scenes).
- Tests: `tests/motion-pack.test.ts`, including a real render through every new move and transition that measures -14 LUFS on the output.
- Step B (planned): Whisper word timings, libass animated word captions, cuts on the spoken word, light sweep and LED glow.

### Where videos render: server or PC (branch `claude/ad-render-server`, 2026-12-15)
The new VPS runs only Creative Factory and Publisher, so **ad videos render on the server by default**; the PC is used when the owner chooses it.
- **Switch:** on the Make videos page, **Render ad videos on: the server / my PC** (owner only; `GET/PUT /api/render-settings`, table `render_settings`, migration 0037; no row means the server). It applies to every ad video still waiting to render.
- **The server:** a prepared video renders on the VPS at once (same renderer, low priority, 2 threads, waits while the load is above `VIDEO_RENDER_MAX_LOAD`), and the PC's claim for ad videos gets nothing, so the PC never takes one.
- **My PC:** as described below: the PC renders, the server takes over when the PC is off, slow or fails.
- **Paper (breed and idea) videos always render on the PC:** they record a 3D page in a browser, which the server has no graphics card for. They wait for the PC to be on.

### Marketing Manager and ad results (branch `claude/marketing-manager`, 2026-12-17)
- **Photos removed from a product (2026-12-18):** a plan edit or approved fix may keep a photo a scene already uses even if that photo was later removed from the product (for example by a resync); only newly chosen photos must be current product photos. Before, such a plan refused every fix with "Choose each scene's photo from this product's photos".
- **Product facts are the truth; fact check (2026-12-18, migration 0042):**
  - Every review, plan review and fix is told (`PRODUCT_TRUTH_RULE`) that the product facts and store photos are the truth about the product's shape and parts (for example how many stakes). Anything that contradicts them is a must-fix; a fix checks every scene's picture description against them even when the review did not mention it.
  - **Fact check** (Marketing Manager box, "Check against the product facts", about $0.15; also offered on the product form after a save that changed the description or facts): Claude reads every plan and video of the product (words and scene picture descriptions, up to 30) with the facts and up to 4 store photos and lists contradictions. Each video with problems (up to 12 at once) gets a script fix started from those reasons (no extra review paid), shown in the same section to approve, edit or discard. Table `product_fact_checks`; `video_script_fixes.reasons`. Route `POST /api/marketing/fact-checks` (owner only).
- **Resync box placement (2026-12-18):** the "The store's text has changed" box and the sync message now appear right under **Resync from store** (and scroll into view); they used to appear above the product form, out of sight, so it looked as if nothing changed.
- **Fixing a remade video (2026-12-18):** after an approved fix is remade, the video box shows **Review the remade video and fix it** (about $0.25). A fix for a video file with no review yet reviews that file first (stills, script, results), saves the notes for it, then writes the fix; the review is kept even if the rewrite fails.
- **Sending a remade video to Publisher (2026-12-18):** Publisher refuses a new version of a video it already approved (`ALREADY_APPROVED`). Creative Factory then sends the remake as a new post with ref `cf-video:<videoId>:<outputAssetId>`, so the running ad keeps the old video and the remake waits for approval. Ad results from both posts count for the same video.
- **No square store photos in scenes (2026-12-18):** store product photos are square mockups and look wrong in a 9:16 video, so a suggested fix can no longer put one in a scene (the USE_PHOTO choice is gone). A picture change is always a new vertical AI image made from the right store photo (the product is copied from it). The owner can still choose any picture by hand in the plan editor.
- **Before videos are made (branch `claude/plan-review`, 2026-12-18, migration 0041):**
  - *Learning from past results:* every new brief and script gets `pastResults`: this product's earlier videos with their lifetime Meta results (spend, purchases, ROAS, hook rate, hold rate) and the Marketing Manager's notes, per angle and hook (`MarketingManagerService.learnings`, at most 20, most spend first). The brief and script instructions tell Claude to build on what sold and avoid what spent without sales.
  - *Brief review* (Step 1, "Ask the Marketing Manager about this brief", about $0.05): marks each angle Keep / Maybe / Drop with a reason and a better hook, and lists missing angles. Runs in the worker, kept on the set as `providerMetadata.briefReview`. "Keep only the angles it marked Keep" ticks them. Its notes on the kept angles go to the script writer as `managerBriefNotes`.
  - *Plan review* (box under each written set, "Review N plans", about $0.20 a plan): for each plan not made yet, Claude reviews the plan (script, scene pictures that exist, past results) and then writes a fix, shown in the same approve/edit/discard panel ("Approve and make the video" or "Approve only"). The review is kept with the fix (`video_script_fixes.notes`); if the rewrite fails, the paid review is kept. Plans already waiting or holding a suggestion for their current version are skipped. Routes: `GET/POST /api/marketing/plan-reviews/:batchId`, `POST /api/marketing/brief-reviews/:batchId` (owner only).
Many ad videos per product made it hard to choose which to run. The **Marketing Manager** box (in Make videos on the product's page, and on a winner's page one box per product its videos were made for) reviews all of that product's finished videos and picks the ones to run first. It only recommends: nothing is posted, and nothing changes on Meta.
- **Ask the Marketing Manager** (owner only; paid, about $0.10 a new video + $0.05 to choose, shown before asking): choose how many to run first (default 5, at most 10). The worker sends Claude (`claude-opus-5-5`, effort `CLAUDE_MANAGER_EFFORT`, default medium) one call per video: 8 stills (0 s, 0.7 s, 1.5 s for the hook, then evenly), the script, on-screen hook, ad text, the product's facts and the video's ad results. The answer is a verdict (RUN / MAYBE / SKIP), score 1-10, angle, checks (hook, product, message, watchability, risk), strengths, **Must fix** and **Should fix**. Then one call chooses: **Run these first** (spread over different angles), **Suggested ad sets** (1-3), **Pause these ads** (spending without results) and **Don't run**. Real results count more than Claude's eye.
- **Long answers (fixed 2026-12-18):** the API passes text limits to Claude as hints only, so a note can run long; on 2026-12-18 one review failed with `$.mustFix[0] is longer than 200`. Now free text past its limit is shortened (ending in …) and extra list items without a minimum are dropped; choices, numbers and the scene count are still checked strictly. Limits raised: Must/Should fix 320, strengths 240.
- **Cost and no repeats:** notes are kept per video file (`video_manager_notes`), so asking again pays only for new or remade videos and the choice. Calls never retry by themselves (`maxRetries: 0`). A failed review keeps what it already paid for; one cut off by a restart is marked failed: click **Ask again**. At most 30 newest finished videos per review.
- **Fix the script (2026-12-18, migration 0039):** under each reviewed video (in **Show the notes on each video**), **Fix the script** (owner only, about $0.08) asks Claude, in the worker, to rewrite that video's script from the review's Must fix / Should fix and the product facts: the on-screen hook, voiceover, call to action, each scene's caption, spoken line and length, and the ad's primary text and headline. The scenes, photos, AI images and clips stay. Problems a script can't fix (for example a photo that hides the product) are listed under **Fix by hand**. The page shows **Now** next to **Suggested (you can edit)**, only the changed parts unless **Show the whole script**. Nothing changes until **Approve and remake the video** (saves through the same checks as a hand edit, saves the ad text, queues a new render) or **Approve only** (the plan becomes "planned"; click Make video later); **Discard** drops it. A fix for a plan changed since it was written is refused. Ads already running keep the old video: send the remade one to Publisher. Ask the Marketing Manager again to review the new file. Table `video_script_fixes`; API `POST /api/marketing/fixes`, `/:id/apply` (`{ after, remake }`), `/:id/discard`.
- **Fix this video: pictures, motion and hook look too (2026-12-18, migration 0040):** the fix call now also gets the store's product photos (up to 10, numbered) and a still of the picture each scene uses (540 px JPEG via FFmpeg), about $0.15 a fix. Per scene Claude may keep the picture, **use a product photo** (drops the AI image or clip), or ask for a **new AI image** from a product photo and a description; and change the motion and zoom point. For the whole video it may move the hook (**top / middle / bottom**) and put a **dark band** behind it. The page shows the pictures now and suggested as thumbnails; each can be put back. Approving makes the new AI images first (paid, the usual image job); with **Approve and remake**, the worker remakes the video once they are ready (`remake_when_ready`), and a failed image stops it with a note to fix by hand. A photo that is not the product's is refused.
- **Hook position and band (all plans):** the plan editor has **Hook position** (Top, Middle, Bottom) and **Dark band behind the hook**; the render recipe carries them (`hookPosition`, `hookBand`, optional, so a PC worker on an older build draws the hook at the top as before). Top 10% down (as before), middle 42%, bottom 64%.
- **Ad results (read-only, free):** Publisher posts each KCF ad video as a hidden Page video and now lists them at `GET /api/intake/kcf-ad-videos`. KCF finds each video's Page post once (`video_ad_posts`), finds the ads in the `META_AD_ACCOUNT_IDS` accounts whose creative uses that post, and reads each ad's lifetime and last-7-day totals (spend, sales, ROAS, CPA, hook rate) into `video_ad_results`. It runs 5 minutes after the worker starts, then every `AD_RESULTS_SYNC_MS` (default a day), or with **Update results now**. It uses KCF's own `META_ADS_ACCESS_TOKEN` (ads_read), the same one as imported winners; Koolezt OS and its token are not used. Ads made from a video's file uploaded by hand (not the hidden post) cannot be matched.
- **Code:** `packages/application/src/marketing-manager.ts` (`MarketingManagerService`, `AdResultsService`), `packages/providers/src/marketing-manager.ts` (prompts, schemas), `HttpMetaAdsGateway.adsForPosts / adTotals / videoStoryId`, `packages/media/src/video-frames.ts`, `apps/web/src/marketing-manager.tsx`. API: `GET /api/marketing?productId=`, `POST /api/marketing/reviews`, `POST /api/marketing/results/sync`. Migration **0038** (`marketing_reviews`, `video_manager_notes`, `video_ad_results`, `video_ad_posts`, `ad_results_sync`). Needs Publisher with `/api/intake/kcf-ad-videos` (branch `claude/kcf-ad-videos`).

### PC render worker (branch `claude/pc-render-worker`, 2026-12-08)
Videos render on the owner's PC (HUNGNVPC: i5-12400F, RTX 3060, on 9 AM–9 PM) when it is online, and on the VPS when it is not. Same renderer either way (`PlanVideoRenderer`), so a video looks the same wherever it was made.
- **Flow:** **Make selected videos** queues a `RENDER_VIDEO` job as before. The VPS worker makes the voiceover (the paid call, once) and stores the voice and music in S3. It then writes a **render recipe** (scene files by storage key + sha256, sizes, moves, captions, focus point, punch, transitions, voice length, style) into `plan_render_jobs` (migration 0032) as `WAITING`.
- **Who renders:** the PC claims the job (`POST /api/render-worker/v1/plan-jobs/claim`, capability `plan-video-v1`), downloads each file with its lease (checksums checked), renders with `h264_nvenc` (falls back to `libx264`), and uploads the MP4 straight to S3 with a signed URL. The VPS checks it with ffprobe (1080x1920, length within 1 s of the recipe's timeline, has sound) and marks the video READY on its next check (every 15 s).
- **Backup on the VPS:** the server renders the job itself (low priority, load gate, 2 threads, as before) when no PC has checked in for 2 minutes, when the PC hasn't taken a waiting job within 10 minutes (`PC_RENDER_WAIT_MS`), when the PC's lease runs out while it is offline, or when the PC failed the job. The server tries a job at most 3 times (`server_attempts`); a retry only renders again and never makes a new voiceover.
- **Screen:** the video list shows "Waiting for your PC…", "Rendering on your PC · 40%…" or "Rendering on the server…", and a **PC online / PC offline** badge. When the PC is offline, **Connect a PC** makes a one-time setup code (30 minutes).
- **Network:** `worker.printwlove.com` already reaches the API through the tunnel and serves only `/api/render-worker/v1/*` (no Cloudflare Access there). Each call needs the worker's own enrolled token (stored with Windows DPAPI on the PC); every job call also needs the job's lease token, so a worker can read only the files of the job it holds.
- **Without a PC worker configured** (tests, local dev) the service renders right after preparing, exactly as before.
- **Build the PC installer (on Windows):** `pnpm install`, download a full FFmpeg build (gyan.dev "essentials": it has `drawtext` and `h264_nvenc`; `ffmpeg-static` has no `drawtext`), then `set RENDER_WORKER_FFMPEG_DIR=<its bin folder>` and `pnpm build:render-worker`. The build stops if that FFmpeg cannot draw captions. Output: `dist/KooleztCreativeFactoryRenderWorker-2.1.0-Setup.exe` (needs Inno Setup 6). The installer asks for the setup code, enrolls the PC, and can start the worker with Windows.
- **On the PC** the worker runs at below-normal priority with all cores but two (`RENDER_WORKER_THREADS`), keeps a 10 GB download cache, and **P** / **R** / **Q** pause, resume or quit it.
- **Worker 2.1.0 (2026-12-12)** also records breed videos (capability `papercut-v1`, see "Breed fact videos, step 2"); it needs Chrome or Edge on the PC. Rebuild and reinstall it on Windows to get breed videos; 2.0.0 keeps rendering plan videos.
- Old desktop-render routes (`/api/render-worker/v1/jobs/*`) were removed in the October rebuild. Code: `apps/render-worker/src/*`, `apps/api/src/plan-render-routes.ts`, `packages/infrastructure/src/plan-render.ts`, `WinnerVideoService.renderVideo` / `routeRender`. Tests: `tests/pc-render-worker.test.ts` (includes a real render through the HTTP routes) and "rendering on the PC" in `tests/winner-videos.test.ts`.

### Deploy (the user runs these; restart needs their sudo password)
Run one command at a time and check each marker before the next:
```bash
cd ~/apps/koolezt-creative-factory && git pull && pnpm install && pnpm build && echo BUILD-OK
DATABASE_URL="$(grep '^DATABASE_URL=' .env.production | cut -d= -f2-)" pnpm db:migrate && echo MIGRATE-OK
sudo systemctl restart koolezt-creative-api koolezt-creative-worker && echo DEPLOYED
```
- Back up `.env.production` before editing it (`cp .env.production .env.production.bak-YYYYMMDD`). Never print secrets; check keys with `grep -c '^NAME=' .env.production`.
- Before a migration that removes data, run `pnpm db:migrate:dry-run` and take a `pg_dump` backup.
- Health check: `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3100/health` should print `200`. Production sets `APP_PORT=3100`; port 3000 is only the local-development default.

### Run with node instead of pnpm + tsx (branch `claude/node-dist`, 2026-12-14)
- **What changed:** `pnpm build` also runs `scripts/build-server.ts`, which bundles `apps/api` and `apps/worker` with esbuild into `dist/server/api.mjs` and `dist/server/worker.mjs`. The packages the root `package.json` lists stay imports; `@koolezt/*` and the libraries only they list (Claude, OpenAI, S3) are bundled in. `pnpm start:api:node` and `start:worker:node` run them. The old `start:api` and `start:worker` (tsx) are unchanged.
- **Why:** `pnpm start:*` keeps a pnpm process, the tsx launcher and esbuild alive next to the app, and compiles TypeScript at every start.
- **Measured on a test VPS** (same shape as production: Oracle ARM, 2 CPUs, 12 GB, Ubuntu 24.04, Node 22.23.5; empty database, fake providers; 3 runs):

  | Service | Old: memory, ready | New: memory, ready |
  |---|---|---|
  | API | about 500 MB, 3.7–4.1 s | about 137 MB, 1.3 s |
  | Worker | about 500 MB | about 160 MB |
- **Switch production** (the user runs it; sudo). The override only replaces `ExecStart`, so the rest of each live unit (limits, paths) stays as it is:
  ```bash
  cd ~/apps/koolezt-creative-factory && git pull && pnpm install && pnpm build && ls dist/server/api.mjs dist/server/worker.mjs && echo BUILD-OK
  for s in koolezt-creative-api koolezt-creative-worker; do sudo install -D -m 644 deploy/systemd/node-dist/$s.conf /etc/systemd/system/$s.service.d/node-dist.conf; done && sudo systemctl daemon-reload && echo OVERRIDE-OK
  sudo systemctl restart koolezt-creative-api koolezt-creative-worker && sleep 5 && curl -fsS http://127.0.0.1:3100/health && echo && systemctl show -p ExecStart --value koolezt-creative-api | grep -o 'dist/server/api.mjs' && echo DEPLOYED
  ```
- **Undo:** `sudo rm /etc/systemd/system/koolezt-creative-{api,worker}.service.d/node-dist.conf && sudo systemctl daemon-reload && sudo systemctl restart koolezt-creative-api koolezt-creative-worker`.
- **After the switch, every deploy must run `pnpm build`** before the restart (the deploy block above already does), or the services keep running the old build.
- The unit files in `deploy/systemd/` now start node directly, for a new server.

### Tests (state on 2026-12-12)
- `pnpm typecheck` and `pnpm test` pass (353 tests on `claude/product-resync`; the 24 skipped are opt-in paid/integration tests).
- The caption-render tests in `tests/winner-videos.test.ts` need an FFmpeg with the `drawtext` filter. The FFmpeg bundled in `ffmpeg-static` has none, so `tests/support/ffmpeg.ts` picks, in order: `FFMPEG_PATH`, a system FFmpeg with `drawtext` (`/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin`), then `ffmpeg-static`. The VPS finds `/usr/bin/ffmpeg` (6.1) on its own; production renders with that same FFmpeg.
- On the owner's Mac, a full static FFmpeg 9.1 from evermeet.cx is at `~/.local/ffmpeg/ffmpeg`. Run tests there with `FFMPEG_PATH=$HOME/.local/ffmpeg/ffmpeg pnpm test`. (evermeet's `getrelease` download API was removed in 2026; use the direct `ffmpeg-<version>.zip` link from https://evermeet.cx/ffmpeg/.)
- The caption font is chosen per platform: DejaVu Sans Bold on Linux, Arial Bold on Windows, and Arial Bold (`/System/Library/Fonts/Supplemental/Arial Bold.ttf`) on macOS, so render tests can run on a Mac.
- The winner-video test harness reports a CPU load of 0 unless a test sets one. Without that, renders were skipped as "server busy" whenever the test machine's load was above 2.5.

### Working rules agreed with the user
- Work in a local clone on a `claude/*` branch. Never commit to `deploy/*`, `codex/*` or `feat/*`, never force-push, and don't edit files on the VPS. Ask before any deploy or merge.
- Paid AI calls (Claude, OpenAI images and voice, Kling, Seedance) are never retried automatically.
- Creative Factory is **not** linked to Koolezt OS.
- Prompts follow the **truth rules** (`TRUTH_RULES` in `packages/providers/src/creative-contract.ts`): no invented reviews, numbers or claims, and no made-up customer testimonials (Meta and FTC rules).
- Don't mention or enforce the team's render time window in the app.

### Open items
- Merge `claude/claude-creative-provider` into main once the user agrees.
- Muse should always fill **Landing page** (only 5 of 22 had one), so cards get pictures.
- Phase 2 (agreed, not started): per-scene motion with the Kling / Seedance API, and a feedback loop from Meta results.
- Breed videos use the page's own composed music while `var/music/upbeat` on the VPS is empty; tracks put there take over.
- Breed videos need PC worker 2.1.0 (build on Windows) and Chrome or Edge on the PC.
- `pnpm lint` has two older errors: `apps/api/src/publisher.ts` (`no-explicit-any`) and `packages/application/src/winner-videos.ts` (`prefer-const`).

## Current implementation status

Milestone 2 adds locally runnable infrastructure around the foundation slice:

- reviewed architecture and provider-boundary design;
- TypeScript workspace and strict build/lint/test configuration;
- reusable product and persistent-project domain contracts;
- versioned concept generation/edit/approval;
- explicit approval gate before scene jobs;
- independently reviewable/rejectable/regeneratable scene attempts;
- PostgreSQL migrations and a transactional aggregate repository; PostgreSQL is the workflow source of truth;
- transactional outbox plus Redis/BullMQ API/worker delivery (at-least-once queue delivery is idempotent via operation keys);
- Fastify API and a small React operational UI;
- ffprobe-based media QA and a tiny deterministic H.264/AAC vertical MP4 fixture;
- configurable, checksum-bound, destination-local atomic READY publication;
- provider-neutral storage, media inspection, and composition ports;
- render QA gate;
- final approval bound to render checksum;
- destination-local atomic READY publication;
- approvals, audit events, provider metadata, and usage-cost records;
- duplicate workflow-job delivery protection.

All default providers are deterministic fakes. The API runtime uses the committed valid MP4 fixture so real ffprobe QA is exercised; no fake provider contacts an external service.

## Claude creative generation

`CREATIVE_PROVIDER=fake` remains the default. Set `CREATIVE_PROVIDER=claude`, `ANTHROPIC_API_KEY`, and optionally `CLAUDE_CREATIVE_MODEL` (default `claude-opus-5-5`) to enable Claude for Creative Strategy, Creative Concepts, Creative DNA analysis, variant copy packages, and narration rewrites. Responses use Claude structured outputs; numeric, length, and item-count bounds that the API does not enforce are restated in the schema and validated locally before any result is accepted. Server-side refusal fallback is enabled.

Worker jobs (Strategy, Strategy-linked Concepts, Creative DNA) make one direct streamed call inside the job at `CLAUDE_BACKGROUND_EFFORT` (default `medium`). Claude has no stored background responses, so an interrupted call is recorded as SUBMISSION_UNKNOWN and never resubmitted automatically. Browser-request actions use `CLAUDE_INTERACTIVE_EFFORT` (default `low`) so they finish within the Cloudflare request limit. `pnpm test:claude-smoke` is explicitly paid/opt-in and requires `KOOLEZT_ALLOW_PAID_PROVIDER_TESTS=true`; normal tests use mocks and never call Claude. `CREATIVE_PROVIDER=openai` remains available as a rollback.

## Creative DNA inputs

Winning-ad analysis never receives the video file itself; the worker prepares measured inputs with FFmpeg. Scene cuts are detected at a 0.3 scene-change threshold and reported as `pacing` (cut timestamps, shot count, average shot length). Up to `CREATIVE_DNA_MAX_FRAMES` (default 30, range 12–60) frames are sampled: densely across the first three seconds, the final frame, one frame just inside each detected shot (thinned evenly when over budget), then even fill. With `DNA_TRANSCRIPTION_PROVIDER=openai` the audio track is extracted and transcribed with segment timestamps (`OPENAI_TRANSCRIBE_MODEL`, default `whisper-1`); segments Whisper marks as probably not speech are dropped, an operator transcript still takes precedence, and a transcription failure is passed to the analysis as `FAILED` instead of failing it. `SCENE_CUT` evidence is kept only near a measured cut and `AUDIO_TRANSCRIPT` evidence only when a transcript exists. Each DNA draft records the frames, pacing, and transcript it was based on in `providerMetadata.analysisInputs`.

## Winner Analysis and Meta Ads

The Winner Analysis page (`/winners`) holds winning ads per Product. Each analysis returns a human-facing report (why it likely won, hook, angle, beat timeline, voice, editing, claims check, next-creative brief) alongside the generation DNA; reports live in `creative_winner_reports` and can be regenerated without touching an approved DNA revision. Winners are filed under the Product's campaign, and every campaign of that Product can use an approved winner.

With `META_ADS_ACCESS_TOKEN` and `META_AD_ACCOUNT_IDS` set, the page lists top ads by date range (spend, purchases, ROAS, CPA, CTR, hook rate = 3-second views ÷ impressions, hold rate = ThruPlays ÷ 3-second views) and imports one: the video is downloaded from Meta's CDN only, lifetime results are copied onto the winner, and analysis starts. If the token cannot read the video, the import falls back to a manual upload that stays linked to the ad. The worker refreshes imported winners' lifetime results daily. The integration is read-only and uses its own token, separate from Koolezt OS.

`VOICE_PROVIDER=fake` also remains the default. Set `VOICE_PROVIDER=openai`, `OPENAI_API_KEY`, `OPENAI_VOICE_MODEL`, and `OPENAI_VOICE_NAME` only to enable server-side OpenAI narration. `OPENAI_VOICE_OUTPUT_FORMAT` defaults to MP3 and `OPENAI_VOICE_INSTRUCTIONS` can provide a short delivery style. OpenAI TTS does not provide native word timing in this adapter, so the provider-neutral narration timing array is safely empty; video composition continues without animated word captions. The existing ElevenLabs adapter remains available but is not required for Phase 1. A real OpenAI voice smoke test is opt-in and requires `KOOLEZT_ALLOW_PAID_PROVIDER_TESTS=true`; normal tests and fake development workflows make no paid calls.

Phase 1 final composition uses the private Windows desktop render worker described below. The optional Creatomate adapter remains in the codebase but is not the primary renderer and is never selected automatically.

`VIDEO_PROVIDER=fake` remains the default fallback. New `AI_VIDEO` scenes default to **Manual / External**: an editor copies the provider-neutral brief, uses Kling, Seedance, or another generator outside Creative Factory, and securely uploads the selected MP4/WebM. The recorded generator/model is provenance only and never triggers an API request. Accepted media is provider-agnostic, so composition consumes it exactly like supplied media. An editor can explicitly select API generation for a new pending attempt; `DEFAULT_VIDEO_PROVIDER` then supplies its fallback. Provider/model and generation method are copied into the immutable scene-attempt snapshot, so later changes never rewrite attempt history. Legacy `KLING_VIDEO` concepts remain readable and retain Kling as their preferred provider, while new concepts use `AI_VIDEO`.

Voice approval remains in `VOICE_REVIEW`; it never starts a render or completes the editor handoff. After the explicit editor-complete action, the owner separately chooses **Render Final Video**. Every attempt snapshots the accepted scenes, accepted voice, checksums, timing, overlays, CTA, and output target. Fake renders remain labelled **TEST RENDER — NOT PRODUCTION OUTPUT** and cannot be published to READY.

## Windows desktop render worker

> **Superseded (2026-12-08):** the current worker (2.0.0) renders plan videos; see "PC render worker" at the top. The text below describes the Phase 1 design.

The VPS remains the only workflow authority. A desktop worker has no PostgreSQL, Redis, OpenAI, AWS, or administrator credentials. It authenticates only to `/api/render-worker/v1`, claims one immutable job under a renewable five-minute lease, downloads only assets in that job's checksum-bound manifest, renders locally, uploads the result, and lets the VPS repeat ffprobe QA before `FINAL_REVIEW`. An offline PC leaves the job safely in `WAITING`; an expired claim can be reclaimed without creating another composition attempt.

The Phase 1 human handoff is explicit: accepting scenes and narration leaves the project in editor review until **Mark Editor Work Complete** validates every accepted media asset and records `READY_FOR_RENDER`. That action creates no render attempt or worker job. The owner later clicks **Render Final Video**, which creates one immutable render attempt and a durable desktop-worker job. The editor/owner labels are workflow separation only; the browser does not yet have authenticated user roles, so true role authorization remains a later security milestone.

Build on Windows with `pnpm build:render-worker`. The reproducible deliverable is `dist/CreativeFactoryRenderWorker-1.0.3-windows-x64.zip`, containing `CreativeFactoryRenderWorker.exe`, `ffmpeg.exe`, and `ffprobe.exe`; Node does not need to be installed on the operator PC. Run `pnpm test:render-worker-sea` after building to exercise secure configuration and authenticated startup through the packaged executable itself. Encoder capability is tested in the order NVENC, QSV, AMF, then libx264. Sources are muted, scaled without distortion over a blurred fill, combined at 1080x1920/30fps using CUT or a 300ms CROSSFADE, mixed with accepted narration and optional low-volume music, and emitted as H.264/yuv420p plus AAC.

Set one random, independently revocable `RENDER_WORKER_TOKEN` in the protected VPS `.env.production`; do not reuse another credential. Restarting the API after that configuration change makes only the worker endpoints available and performs no render. With the existing SSH tunnel active, configure the Windows executable once:

```text
CreativeFactoryRenderWorker.exe configure --server http://127.0.0.1:3100
```

Enter the matching token at the worker's non-echoing prompt. The token is passed to built-in Windows PowerShell through stdin and stored separately as `worker-token.dpapi`, encrypted with Windows DPAPI CurrentUser so only the same Windows user on the same installation can decrypt it. Non-secret configuration and a stable worker ID live in `config.json` under `%LOCALAPPDATA%\KooleztCreativeFactoryRenderWorker`. The checksum cache is capped at 10 GiB by default (oldest entries are removed first); override it with `RENDER_WORKER_CACHE_MAX_BYTES`. Launch the executable manually when rendering is desired. Tailscale can later replace the tunnel by re-running configuration with the private HTTPS URL; the protocol does not change. Auto-start and auto-update are deliberately not enabled in Phase 1.

To deliberately use Kling for a scene, set its server-side `KLING_API_KEY`, `KLING_VIDEO_MODEL` (for example the currently documented `kling-3.0-turbo`), and `EXTERNAL_MEDIA_DELIVERY_PROVIDER=s3` with private S3/R2 credentials. Product images are staged as short-lived server-side references; Kling never receives a private filesystem path. `KLING_MAX_CONCURRENCY` defaults to a conservative one worker operation and should be aligned with the account's documented capacity. Provider output is downloaded into private storage and must pass local ffprobe video QA before human review. See [verified Kling API facts](docs/kling-api-facts.md).

Seedance is optional and remains inactive until explicitly selected for a scene. Configure `SEEDANCE_API_KEY`, `SEEDANCE_VIDEO_MODEL` (default `dreamina-seedance-2-5-260628`), and `SEEDANCE_API_BASE_URL` (default BytePlus LAS AP Southeast 1), plus `EXTERNAL_MEDIA_DELIVERY_PROVIDER=s3` for private reference-image staging. The adapter submits a documented Seedance 2.5 task and polls its known task ID; it never retries an ambiguous creation request. It requests silent source clips (`generate_audio=false`) because final narration is supplied separately. Completed provider output is only a temporary transport URL and is ingested to private Koolezt storage before ffprobe QA. See [verified Seedance API facts](docs/seedance-api-facts.md). Normal tests use mocks and make no BytePlus calls.

`pnpm test:creatomate-smoke` is explicitly paid/opt-in. It additionally requires `KOOLEZT_ALLOW_PAID_PROVIDER_TESTS=true` and a temporary `CREATOMATE_SMOKE_MEDIA_URL`; it never runs in normal tests or CI.

`pnpm test:kling-smoke` is also explicitly paid/opt-in and refuses to submit unless `VIDEO_PROVIDER=kling`, `KOOLEZT_ALLOW_PAID_PROVIDER_TESTS=true`, `KLING_API_KEY`, and `KLING_VIDEO_MODEL` are all set. It submits one three-second 720p text-to-video task; it never runs in normal tests or CI.

Not yet implemented:

- Meta adapter;
- Ubuntu/Nginx deployment assets.

## Private VPS runtime

The API and worker are separate processes. The worker also performs durable transactional-outbox dispatch, so no third dispatcher service is required. Build first, then start `pnpm start:api` and `pnpm start:worker`; the API serves the built React application from `dist/web` and binds to `127.0.0.1` only.

Draft systemd units are in `deploy/systemd/`. They deliberately use a protected environment file and do not configure Caddy or public routing. The deployment order is: deploy a committed release, `pnpm install --frozen-lockfile`, run `pnpm db:migrate` once, run `pnpm build`, then restart only the Creative Factory API and worker units.

See [the architecture](docs/architecture-phase-1.md) and [critical review](docs/architecture-review-phase-1.md).

## Local commands

```bash
pnpm install
docker compose -f docker-compose.dev.yml up -d
# set DATABASE_URL, REDIS_URL, WORKING_MEDIA_ROOT and READY_ROOT in .env
pnpm db:migrate
pnpm dev:api
pnpm dev:worker
pnpm dev:web
pnpm typecheck
pnpm test
KOOLEZT_TEST_DATABASE_URL=postgres://creative_factory:creative_factory@localhost:5432/creative_factory KOOLEZT_TEST_REDIS_URL=redis://localhost:6379 pnpm test:integration
pnpm lint
pnpm build
```

Example local URLs are `postgres://creative_factory:creative_factory@localhost:5432/creative_factory` and `redis://localhost:6379`. The API listens on port 3000 and the Vite UI on port 5173. The development authentication fallback is deliberately limited to `x-koolezt-actor`; production exposure must be protected by the VPS reverse proxy/internal identity layer before use.

`READY_ROOT` is an ordinary local path. It may later be a mounted OneDrive-synchronised directory; no OneDrive API is used. The worker must be running separately from the API. It polls the transactional outbox, and a restart re-enqueues pending/running database operations safely.

Product assets are uploaded privately through the Product Library. The server accepts PNG, JPEG, WebP, MP4, and WebM only; it enforces `PRODUCT_ASSET_MAX_BYTES` (100 MiB by default), checks basic file signatures, generates storage keys and opaque IDs, and records the original filename as metadata rather than using it as a path.

External provider delivery is disabled by default. When enabled with `EXTERNAL_MEDIA_DELIVERY_PROVIDER=s3`, the S3-compatible adapter copies only trusted internal assets to a private, operation-scoped staging key and returns a short-lived presigned GET URL. It does not replace working storage or READY output. For standard AWS S3, set `S3_REGION` to the bucket's actual AWS region and leave `S3_ENDPOINT` empty; custom endpoints and `S3_FORCE_PATH_STYLE=true` are for S3-compatible services such as R2. Configure bucket lifecycle expiration as a cleanup safety net.

Signed URL TTL controls temporary provider access; staged-object retention is separate and is tracked durably for cleanup/retry. Configure a conservative lifecycle policy for the `provider-staging/` prefix as a second safety net, never as a replacement for application cleanup.

The normal test suite never makes network or paid-provider calls. Real provider smoke tests will be separate and require both credentials and `ALLOW_PAID_PROVIDER_TESTS=true`.


Production durable media can use the existing private AWS bucket with `DURABLE_MEDIA_PROVIDER=s3`. New manual scene uploads and desktop render transfers use exact-object presigned S3 operations while legacy local media remains readable. Retention is performed by the existing worker, and approved final objects are retained indefinitely. See [durable S3 media, CORS, IAM, and retention](docs/s3-durable-media.md).