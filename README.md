# TerraGlide

[![Gliding over Manhattan in TerraGlide](https://github.com/Eabusham2/TerraGlide/raw/main/media/TerraGlide-thumbnail-max.png)](https://github.com/Eabusham2/TerraGlide/raw/main/media/TerraGlide-thumbnail-max.png)

**Play it: <https://eabusham2.github.io/TerraGlide/>**

**Play online with everyone: <https://terraglide.dpdns.org/>**

A first-person world exploration game that runs in a browser. Press one key and
you are dropped somewhere random on Earth. Open a pair of elytra, dive to build
speed, flare to trade it back for height, fire a rocket when you run out of
both — and go and look at what is down there.

Play on your own, or online with everyone on one shared map — with accounts,
friends, parties, chat, proximity voice and sword fights. Fly the Moon, Mars and
twelve more worlds at their real size. Keyboard and mouse, touch screens, game
controllers and VR headsets all work.

It is a plain webpage: HTML, CSS and JavaScript modules. No build step, no
install, no framework. The only dependency is three.js, which is vendored into
`vendor/`.

---

## Run it

The published build is at <https://eabusham2.github.io/TerraGlide/> — nothing to
install, it runs in the tab.

**No internet at all?** Download
[terraglide.html](https://eabusham2.github.io/TerraGlide/terraglide.html) — the
whole game in one file. Save it anywhere and double-click it; no server, no
install, works on a Chromebook. It still needs a network for the map data, because
the map data is the world — there is no offline stand-in for it.

**One file, always current?** Download
[terraglide-online.html](https://eabusham2.github.io/TerraGlide/terraglide-online.html)
instead. It is about 15 KB and holds no game: it loads everything from the
published site, so it never goes stale and never needs rebuilding. The two are
opposites — one carries the whole game inside it, the other fetches it each
time and is always the current version. Either way you get everything the site
has, photorealistic 3D included.

Both are build outputs rather than sources, so they are not in the source tree.
`npm run build` writes them, and every push to `main` publishes them to the
site, to the [`singlefiles`](https://github.com/Eabusham2/TerraGlide/tree/singlefiles)
branch, where the two sit side by side with a note on which to pick, and to the
[release](https://github.com/Eabusham2/TerraGlide/releases) for the current
version.

To run the source copy: browsers refuse to load ES modules from `file://`, so
the folder has to be served over HTTP. Any static server works; one is
included:

```sh
node serve.mjs          # http://127.0.0.1:8080
node serve.mjs 3000     # or pick a port
```

or, without Node:

```sh
python3 -m http.server 8080
```

Then open the address it prints. Needs a browser with WebGL 2 (anything current).

There is nothing to install to play: there are no runtime dependencies.
`npm install` only fetches Playwright, which the browser checks under
[Checking it works](#checking-it-works) drive. `npm start` runs the static
server above, `npm run build` (or `node tools/bundle.mjs`) rebuilds the single
files, and `npm run check` builds and runs the quick checks.

**Touch screens** — on a phone, tablet or a Chromebook used as a tablet, an
on-screen stick and buttons appear by themselves: left thumb moves, drag the
right side to look, buttons for wings, boost, jump, dive, 2x, teleport and the
map. Dive is held: it drops the nose in the air and takes you under in water.
On the world map one finger moves it and two zoom. A phone's screen is mostly
for the view: the toolbar is one button in the corner with the rest behind it,
the minimap is a quarter of the way across, and everything is drawn smaller. A
tablet, a laptop or anything bigger has it all at full size.

**Game controllers** — an Xbox, PlayStation, Switch Pro or any other controller
the browser knows works as it is: plug it in or pair it and press a button.
Left stick walks (half a push is half a pace), right stick looks — with Do a
Barrel Roll on, in a glide the right stick rolls and pitches and the left
yaws — **A** jumps (twice to open the wings), **B**
crouches and dives, **X** opens or stows the wings, **Y** surges, **RT** fires
a rocket or swings the sword in hand, **LT** fires a rocket, the bumpers step
through the hotbar, pressing the left stick sprints (until you stop) and the
right stick changes perspective, the d-pad opens the world map (up), drops a
waypoint (down, twice to remove one) and zooms the minimap (left and right), **Start** is the menu
and **Back** the controls card. In any panel the d-pad moves between its
buttons, **A** presses and **B** backs out — and a button pressed on a panel
does nothing in the game until you let go of it. It shakes for a hit and a
rocket where the pad can, and **Settings → Controls** has its look speed,
inverted look and vibration.

**VR** — in a headset's own browser (Quest, Pico, Vision Pro), or a desktop
browser with a PC headset, a **VR** button appears on the toolbar. Inside, you
look with your head and the wings take you where you look; the left hand's
stick walks (and banks, with Do a Barrel Roll on), the right turns you thirty degrees a push, the right
trigger fires a rocket (or swings the sword) and the left one fires a rocket,
**A** jumps, **B** the wings, **X** surges, **Y** drops a waypoint (twice removes one), the left
grip crouches and dives, and the right grip and right stick press step through
the hotbar. A small panel below your view shows speed, height, hearts and the
rocket in hand. It is first person whatever the view setting says: on foot you
see your hands rather than your own body around you, gliding you see your
wings, and with the freecam out (`Q`, playing locally) your whole body again.
Leave with the headset's own exit, or the **VR** button again on a desktop.

---

## First flight

| | |
| --- | --- |
| `W A S D` | walk |
| `Shift` / `C` | sprint / crouch — `C` also dives when you are swimming |
| `Space` | jump — press again in the air to open the wings, and again to stow them |
| mouse buttons / `E` | fire a rocket, which opens the wings for you (see mouse modes below) |
| `1`–`5` | rockets — the number is the burn in seconds, and the power |
| `V` | speed mode — everything at 2x for a while, then a cooldown |
| `R` | random teleport |
| `G` | world map · `M` minimap on/off · `=` / `-` minimap zoom |
| `B` | drop a waypoint — press twice quickly to remove the one you look at, point at on the map, or stand within 250 ft of · `P` copy coordinates |
| `F` | open or stow the wings — no double-jump timing needed |
| `Q` | freecam · `F5` perspective (first / third / second) · `[` / `]` shrink / grow |
| `L` | swap mouse mode · `F1` hide HUD · `F2` controls · `F3` debug · `F4` copy diagnostics · `Esc` settings |
| `O` | pause — stop the world without opening anything |
| `6` | the sword — click to swing; `E` still fires your last rocket |
| `U` | other worlds — the Moon, Mars and the rest · `H` set your lander down (off Earth) |
| `K` | play online — join a server and sign in |
| `T` / `/` | chat / type a command (online) · `Tab` players list |
| `J` | teleport menu (online) — pick TPA or TPA here, type part of a name, press Enter |
| `Y` / `N` | accept / deny a teleport request · `Z` push to talk |

Every one of those is rebindable in **Settings → Controls**.

You are 6 ft (1.83 m) by default and can grow to about 40x, which changes
your stride, your jump and how the world reads underfoot. Deep water holds you
up — jump to rise, crouch to dive, and the sea floor is where the bottom
actually is, so you can swim down to it.

### Flying

There is one set of wings, and it is Minecraft's, transcribed from
`LivingEntity.updateFallFlyingMovement` rather than approximated:

- **Gravity** is discounted by up to three quarters while you are level, by
  `cos(pitch)²`, so pointing anywhere but flat costs you.
- **Sinking pushes you forward.** A tenth of your sink is credited back as
  speed along the way you are looking, best when level and nothing at all when
  pointed straight down.
- **A pull-up trades speed for height** at several times the rate it costs.
- **Drag** multiplies the velocity by 0.99 / 0.98 / 0.99 every tick, which is
  what sets both terminal velocities.

Every number a Minecraft player can measure comes out at Minecraft's own
figure. Level flight sinks **2.99 m/s** while making **30.2 m/s** — a
**10.1 : 1** glide. A vertical dive terminates at **78.4 m/s**. A rocket
accelerates you toward 1.5 blocks a tick along your look.

Exactly one constant differs from vanilla, and it is the one the famous
manoeuvre lives on: the climb trade, 3.2 in Minecraft and **4.5** here.

That is not a preference, it is a measurement. Sweeping this model over every
two-phase dive-and-climb cycle — every angle from one degree to eighty-five,
every cadence from a tenth of a second to twelve seconds — the best 3.2 can
manage is a **sink of 1.4 m/s**. Better than the 3.0 m/s of holding level, and
a glide stretched to twice its length, but still a glide: it ends. The reason
is structural. Diving buys *vertical* speed, only a tenth of that leaks into
forward speed each tick, and a pull-up spends *forward* speed — so the loop
leaks faster than 3.2 refills it, and the 45/45 does not close.

4.5 is where it closes, with room to fly it badly. What it changes and what it
deliberately does not:

- **unchanged** — level glide, because the term only pays with the nose up.
  Still 2.99 m/s of sink and still 10.1 : 1.
- **unchanged** — every dive, and so both terminal velocities.
- **unchanged** — holding *any* fixed angle, which still sinks: 1.1 m/s at
  ten degrees up, 2.6 m/s at forty. There is no nose-up-and-wait exploit;
  pointing at the sky is still the slowest way down.
- **changed** — a dive-and-pull cycle flown with a rhythm. Forty degrees
  down and forty up, six seconds each way, climbs at about **5 m/s**. Three
  seconds each way barely holds. A second and a half each way still loses
  2.6 m/s.

So the cadence is the skill in it, which is what makes a manoeuvre worth having
a name. All of that is checked on every build.

Rockets add energy on top. **The slot number is the burn in seconds** — a
Rocket V pushes for five of them — and it is also the powder behind it,
compounding a fifth at a time, so the step from IV to V is bigger than the step
from I to II and a Rocket V is a shade over twice a Rocket I. The push itself
accelerates you toward 1.5 blocks per tick, which is 30 m/s, and then drag
takes it back once the burn is spent. There is no cooldown; light another
whenever you like.

**Opening the wings** is Minecraft's gesture: press jump to leave the ground,
press it again while you are off it. Two presses in total — that is what a
double jump is. Pressing it once more in a glide stows them. `F` does the same
with no timing window at all, which matters on a machine slow enough that the
gap between two frames is longer than the half second you spend in the air.

On foot you move like a person: 3 mph walking and 7 mph with sprint held
(1.34 and 3.13 m/s), and sneaking is three tenths of a walk. The view on foot is
7° narrower than the field of view setting, and sprinting opens it back up.
Jumping and falling are Minecraft's numbers: a jump that clears exactly a block
and a quarter, and a fall that reaches terminal velocity instead of accelerating
forever.

Where there is snow on the ground you walk in it. You start on top and go in a
little further with every step, and slowly while you stand: footprints first,
each deeper than the last, and once you are in it a furrow behind each leg. They
fill in again behind you in a minute or two, sooner while more is coming down. A
jump puts you back on top at once while you are still leaving prints, and out of
the furrows it takes two or three.

Speed mode multiplies *displacement*, not forces — you cover twice the ground
without the aircraft handling like a different machine. It comes on like a
switch and goes off like momentum: it bleeds away over a few seconds, and a
firework burning while it does holds it up longer.

### Do a Barrel Roll

**Settings → Controls → Do a Barrel Roll flight**, off by default, makes elytra
flight work the way the Minecraft mod of that name does. Off, the wings are
vanilla: the mouse looks against the world, the horizon stays level and
straight up is as far as you can pitch. On, while the wings are open:

- **Mouse left and right rolls you** about the way you are pointing, and
  **up and down pitches** you about your own wings, not the sky's. Rolled on
  your side, pulling up is a hard turn.
- **The strafe keys yaw** — a gentle rudder, about seventy degrees a second.
- **A bank turns you.** Lift leans with the wings, so the flight path curves
  toward the low wing, faster the faster you go, and not at all upside down.
- **Nothing stops a loop.** Keep pulling and you go over the top, through
  inverted and round.
- The mouse is smoothed the way the mod's is, so a flick is a quick, firm roll
  rather than a jump of the horizon, and a bank stays where you leave it.
- **Landing, stowing the wings or hitting water** brings you back level.

The physics underneath are the same Minecraft wings; only how you point them
changes. A controller's right stick rolls and pitches like the mouse and its
left stick yaws; the touch screen's look drag does the same. In a VR headset
your head is the camera, so the view stays level and the left stick banks the
wings instead. Creative flight and the freecam are not affected.

### The two mouse modes

- **Locked pointer** (default) — the cursor is captured, the mouse only looks
  around, and *either* mouse button fires a rocket. Click the view to capture.
- **Click and pan** — the cursor stays free for the map and panels. Drag with
  left to look, right click boosts, a plain left click lands. The two buttons can
  be swapped in **Settings → Controls**.

`L` switches between them at any time.

---

## What is on screen

- **Address and coordinates**, bottom left, with a copy button, plus altitude,
  height above ground, speed, heading and what you are currently doing.
- **Seasonal temperature**, top left: the average temperature for the season you
  are standing in, from latitude, elevation, time of year and how much land
  surrounds you. It is a climate model, not a weather feed, and says so.
- **Minimap**, top right: satellite imagery for ground you have seen, and a
  drawn street map for ground you have not — so the whole world is legible,
  with named roads and coastlines where you have not been, and photography
  where you have. The boundary is what you could actually see from where you
  were, worked out from the geometric horizon at your height rather than from
  the square you were standing in — but never more than 2 km from you, however
  high you climb, so the map shows where you went and not everything you could
  see from the top of a climb — and it is feathered so it reads as a shape
  you flew rather than a staircase of tiles. It fills in behind you as you
  travel. Zoom with `=`/`-` or the wheel, click it to open the big map.
  Each square of the map is drawn by how much of it you have actually seen,
  so the explored shape is the same at every zoom rather than growing as you
  zoom out.
- **World map** (`G`): the same thing at any zoom, plus search, your waypoints,
  your drawn paths, and how much of the world you have covered. Drag to pan,
  wheel to zoom. At the top it shows how much of the world is explored, by
  area, as percentages to seven decimal places that move while you fly: of the
  **whole Earth** (poles and oceans included), and of its **land** on its own
  (lakes count as water; from a seven-kilometre grid of Natural Earth's
  coastlines). Yours when you play alone; everybody's together on a server,
  with yours under each.
- **Your trail**: a thin line of everywhere you have been, recorded as you go
  and drawn on both maps. A teleport starts a new leg, so it never draws a line
  across an ocean you did not cross.

---

## Playing with other people

Every time the game starts it asks how you want to play: **Play locally**, on
your own with everything kept in this browser, or **Play online with
everyone**, which joins the main lobby: the public server everybody plays on
together, where whatever anybody explores goes on one map, kept by the server
for good. The online button says whether the main lobby is up, and beside its
ping and signal bars (green, yellow or red) how many are playing there and, if
you have signed in to it from this browser before, how many of your friends are
on (*2/7 friends*), checked every two seconds; if the lobby is down the button
greys out with a red light until it answers again. The first time, a few short cards come before it on what the
game is and how to fly (*How it works* on that screen shows them again). A page
opened from an invite link, or with `?local`, has already chosen and goes
straight in.

On a server your ping to it shows in the bottom-right corner, after the frame
rate (*Settings → Show performance readout*), with the same bars: green under
120 ms, yellow under 250, red beyond that or when the server stops answering,
and *offline* when the connection is down. Beside it, live, how many are
playing on the server and how many of your friends are on, of all of them.

In the game, press `K` (or **Play online** in the toolbar) and press **Play on
the public server**, or type another server's address. **Play as a guest** needs
only a name: you explore, fly with everybody and chat as `[guest] Alex`, and
nothing you explore is kept for next time or added to the world's total. To keep
it, sign up with a username and a password the first time and signs in after that; the
server keeps the account (the password only as a salted hash), the session and
everything the player does there. Signing in from a second place signs the
first one out. **Change password** is in the Online panel (`K`), or
`/password old new`. Playing alone and playing on a server are kept apart: what
you explore, your trail and your waypoints on a server live on the server, and
none of it touches your own offline save.

On a server you get:

- **Everybody else, in the world and on every map.** Each player gets a colour
  of their own, used for their jacket and wings, their arrow on the minimap and
  the world map, their mark on the compass and on the **locator bar** above your hearts
  (bigger the closer they are, with a notch above or below when they are higher
  or lower), and their name tag.
- **What everybody has discovered, on one map.** Ground anyone on the server
  has explored is uncovered on your maps too, with a faint wash over the parts
  you have not been to yourself — on from the start (*Settings → Online →
  Everyone's discoveries*). Paths are lines in each player's colour: tick
  *Everyone's paths*, or *trail* / *discovered* next to anyone in the players
  list (`Tab`) to see just theirs.
- **Friends.** Press *Friend* next to someone in the players list, or type
  their name in the box at the bottom of it, or `/friend add name`. You hear
  when friends come online and go, and can let them teleport to you and pull
  you into their party without asking — or take every friend request without
  being asked (*Settings → Online*). A request sent to somebody offline waits
  for them.
- **Parties.** Press *Party* next to someone, or `/party invite name`: up to
  eight of you, with a leader. A party talks on voice however far apart its
  members are — on another world too, like a radio when they are out of
  earshot — has its own chat (`/pc message`), its own **waypoints** (*Mark
  here for the party* in the players list, or *Party waypoint at centre* on
  the world map; they show on every member's maps and compass), and a tick,
  *teleport with the party*: when the leader teleports, travels to another
  world or presses *Gather the party*, everyone with it ticked comes along.
  `/party leave`, `/party kick name`, `/party leader name`, `/party list`.
- **Teleport requests, Minecraft-style.** `/tpa name` asks to go to someone,
  `/tpahere name` asks them to come to you; they answer with `/tpaccept` or
  `/tpdeny`, or with `Y` / `N` on the prompt that appears. A request lasts
  forty seconds. Or press `J` for the **teleport menu**: pick *TPA* or *TPA
  here* (`Tab` switches), type a few letters of the name — the list narrows as
  you type — and press `Enter`. Admins also get the instant `/tp`.
- **Chat**: `T` to talk, `/` for commands, `/msg` to whisper, `/near` for the
  players within a few kilometres of you, `/help` for the rest.
- **Proximity voice**, if you switch it on in *Settings → Online*: players near
  you hear you from where you are, fading out with distance — push to talk on
  `Z`, or always on.
- **Swords.** Slot 6 is a sword in server play only; local play keeps five rocket slots. Click to swing, Minecraft's way: a full swing
  every 0.625 s does full damage, a falling swing is a critical, and ten
  hearts is a life. The server decides every hit, so nobody can reach
  further or hit harder than the rules allow. Nobody can be hurt within a short
  walk of the spawn, and a fight blocks teleporting away from it for ten
  seconds.
- **No cheats.** On a server the cheat panel, freecam, size changes and pause
  are off; speed over the ground is checked (a surge is allowed only for as
  long as a surge lasts); hits, damage, health, oxygen and the explored map
  are the server's; teleports go only where the server sends you; and random
  teleports are chosen by the server. A page that keeps sending what the game
  cannot do — moving impossibly fast, arriving somewhere it was not sent,
  hitting from out of reach or without a sword — is scored for it, kicked,
  and on repeat kicks banned for a while; admins are told each time.
- **Admins** get an **Admin panel** in the Online panel (`K`): who is on, with
  *Go to*, *Bring here*, *Heal*, *Kick* and *Ban*; the bans, to lift; what the
  anti-cheat has seen; PvP and new accounts on or off, the welcome message,
  announcements and the spawn point — and the same as chat commands
  (`/help`). A server can lock admin powers behind an access code the host
  sets; see [HOSTING.md](HOSTING.md#admins).

To **host a server** — on your own computer for friends on the same wifi, or
on the internet for anyone — see **[HOSTING.md](HOSTING.md)**. It is one Node
process with nothing to install: `node server/server.mjs`, then open
<http://localhost:8080>.

---

## Other worlds

Press `U` for the worlds: the Moon, Mars, Mercury, Venus, Ceres, Vesta, Io,
Europa, Ganymede, Callisto, Titan, Enceladus, Pluto and Charon. Each one is
NASA's and the USGS's own photography over their own altimetry, at real size —
and where a mission never measured the relief, the ground is flat rather than
made up.

- **Gravity is the world's own.** The Moon pulls a sixth as hard, so a jump
  goes six times as high; on Enceladus, a hundredth.
- **So is the air.** Wings need air to push on: on the Moon and every other
  airless world they do nothing at all, you fall like a stone and keep whatever
  speed a rocket gave you. Mars's air is a sixtieth of ours — a glide there is
  a fall with opinions. Titan's is thick and its pull is weak, which makes it
  the best gliding in the solar system.
- **Your suit has five minutes of oxygen.** It refills at the landing site and
  at your **lander**, which you can set down anywhere with `H`. Run out and you
  start losing hearts.
- **The sky is the right one.** Black in a vacuum with the real stars in it
  (the Yale Bright Star Catalogue, every star to magnitude 5.5, at its real
  place), butterscotch on Mars with a blue sunset, orange haze on Titan,
  yellow overcast on Venus. The sun is where the world's orbit and rotation
  really put it, and its size is right for the distance. Earth hangs still over
  the Moon's near side — two thirds of the way up the sky from Tranquility
  Base — and over Io, Jupiter is nearly forty times as wide as our full Moon.
- **Places have their names.** The corner says where you are from the IAU's
  gazetteer — *Mare Tranquillitatis*, *Jezero crater* — the world map's search
  finds any named feature, and a random teleport lands on one.

Earth's own extras — buildings, weather, the sea, street photography,
addresses — stay on Earth.

---

## Map data

**TerraGlide ships with no map data and no API keys.** It fetches the real thing
at run time, keyless by default: Esri World Imagery for photography, AWS Terrain
Tiles for relief, OpenStreetMap for what is standing on the ground. No account
needed to fly.

Everything you fly over is measured. There is no generated world behind it and
no fallback planet, because a fractal continent is a convincing-looking lie
about somewhere that exists.

Open **Settings → Providers** to change any of it:

| Slot | Options |
| --- | --- |
| Photorealistic 3D | Google Photorealistic 3D Tiles (needs a key), the same via Cesium ion (needs a token), or off — with a four-step detail dial |
| Imagery | Keyless: Esri World Imagery (the default), Sentinel-2 cloudless, USGS imagery (United States), NASA GIBS (this week's Earth). On a key: Google Maps, Bing Maps, Azure Maps, Maxar SecureWatch, Cesium ion imagery, Mapbox Satellite |
| Elevation | AWS Terrain Tiles (Terrarium — keyless, the default), Mapbox Terrain-RGB, Bing Maps elevation |
| Street level | Google Street View, Mapillary, or off |
| Reference map | Esri World Street Map or OpenFreeMap (OpenMapTiles vector schema), both keyless |
| Buildings | OpenStreetMap footprints, infrastructure and bridge decks via Overpass, on by default |
| Addresses | Apple Maps if a token is set, Google Geocoding if a key is set, otherwise Nominatim |

Apple is addresses only, and that is not an omission. Apple publishes no map
tiles for third-party use: MapKit JS draws its own map into its own view and
cannot be draped over terrain, and the Server API is geocoding and search. There
is no Apple satellite imagery, elevation or 3D to fetch, from any endpoint, at
any price — so the token slot buys place search and nothing else.

Requests go straight from your browser to that provider, on your quota and under
their terms — see `THIRD-PARTY.md` for the links, and read them before you switch
a provider on. Nothing is cached to disk, nothing is re-published, and the
keyless endpoints are rate limited in code because they are community services.
Attribution for whatever you have selected stays in the corner of the screen and
must not be removed.

If a provider cannot be reached, the status line says so rather than leaving you
guessing — and nothing is invented to cover for it. Missing *photography* over
measured ground is coloured from the elevation instead: height, depth below sea
level, slope and latitude, which cannot fail to line up with the land it is
painting. Missing *elevation* is left flat rather than given invented relief;
the code can tell "no data" from "sea level" and does not confuse the two.
Ground that has not arrived yet is a hole you can see the sky through, and it
stays that way until the real thing lands.

A provider you have selected but not given a key to falls back to the keyless
one in the same list rather than leaving the ground bare, and the status line
names both.

### Three tiers, most real first

1. **With a Google key or a Cesium ion token** — switch on **Settings →
   Providers → Photorealistic 3D** and you get the actual scanned world, built
   from oblique aerial photogrammetry. The buildings, the trees and the bridges
   are *in the mesh*. Nothing is placed, filled in or invented, and the game's
   own terrain, scenery and footprints step aside wherever those tiles are
   drawn. The copyright that comes back with the tiles is shown in the corner,
   because the terms require it.

   Two routes to the same dataset, so the game does not depend on one account:
   Google's own **Photorealistic 3D Tiles** on a Maps Platform key, or the same
   tiles through **Cesium ion** on an ion access token — a different provider
   with a different quota. Swapping between them drops the old session and
   reconnects.

   Microsoft is the obvious third and is not available to anyone: Flight
   Simulator gets its Bing photogrammetry through an internal agreement, Bing
   Maps never published a 3D tile API, and the platform is being retired into
   Azure Maps, which does not serve photogrammetry either. Cesium ion is the
   real equivalent, carrying the same scanned data. Azure *is* wired up for
   satellite imagery, which is the part of it that does exist — see the
   providers table above.

   Photogrammetry is far heavier than the ordinary world, so **3D detail** has
   four steps. It sets how deep the tile tree is walked, and so how many
   triangles arrive and how much is held in memory: drop it before giving up
   on 3D altogether.
2. **With no key** — everything below: real satellite imagery, real elevation,
   real OpenStreetMap buildings and land cover. None of it needs an account.
3. **With no network at all** — nothing. There is no offline world any more.
   The game boots, the sky and the flying model work, and the ground stays
   empty until it can reach a provider, because the alternative was a fictional
   planet wearing a real place's coordinates.

The 3D loaders are fetched only when you turn the option on, so a player who
never touches it never downloads them. The single-file build carries them
inlined instead — a file:// document has no module loader to resolve an
on-demand import with — and asks the published site for the Draco decoder,
which is a megabyte of WebAssembly and does not belong in a download. So the
one-file copy flies the scanned world too, given a key and a network.

### What is standing on the ground

Satellite imagery draped over elevation is flat, so the world also grows real
geometry — and every bit of it traces back to OpenStreetMap. Buildings are
extruded from surveyed footprints to surveyed heights, with the roof shape the
survey recorded; masts, chimneys, gasometers, water towers and wind turbines
stand up where they are mapped; bridge decks are lifted to their `layer` so a
viaduct is not painted onto the valley floor. **Where OSM has nothing mapped,
nothing is drawn.**

Woods are the one thing on the ground that is *not* geometry, and that is a
deliberate choice made twice over. No public dataset anywhere records where
each trunk stands, so a forest of individual trees would be a forest of
invented trees — and both attempts at standing a wood up as geometry measured
*worse* than leaving it alone, because a sheet coarse enough to be affordable
loses more of the photograph than its shading adds.

What a wood gets instead is relief in the shading. OpenStreetMap's
`natural=wood` and `landuse=forest` are rasterised into a mask that says only
*where*, and the ground shader does the rest at the photograph's own
resolution: crown-scale light and shade, shallower for the narrow regular
crowns of a conifer than for the wide lumpy ones of a broadleaf, so a forest
reads as a canopy rather than as a green wash. Nothing is built, nothing is
placed, and the ground you walk on does not move. Measured over the Black
Forest at seventy metres, contrast at crown scale went from 11.34 to 11.95
while the photograph's own pixel-scale detail held — up on both counts, where
the two geometry attempts went down. Where no wood is mapped the mask is zero
and the ground is exactly what it was, to the pixel.

Individually mapped trees are the exception — those stand exactly where the
survey put them.

Land cover comes down the same Overpass queue as the buildings, one request at
a time with a gap and a backoff, because it is a donated service.
**Settings → Graphics** turns the scenery off and sets how far it fills in —
420 m to 1.9 km depending on the preset. Beyond about 400 m the trunks thin
out with distance, so the far edge costs a fraction of the near field while
the wood still reads as a wood. Alongside them stand the things OSM maps that
are not buildings: bridges, piers, towers, masts, chimneys, water towers,
silos, gasometers, cooling towers, pylons and wind turbines, each at its
mapped height where the data records one. That layer is most of what makes a
skyline read correctly from the air, and none of it needs a key.

#### What is real, and what is not

One rule, applied in one order, everywhere:

1. **Photogrammetry**, if you have a key for it. The buildings and the trees
   are in the mesh because somebody flew over them. Everything below stands
   aside where it draws.
2. **Surveyed data**, but only for things that *have height*. OpenStreetMap
   for buildings, infrastructure and land cover; real elevation for the
   ground. A mapped wood has a real boundary; a chimney tagged 180 m is 180 m
   tall.

   Where OSM records a `height` or a storey count, that is what gets built.
   Where it does not — most buildings, globally — the height is *estimated*,
   and the estimate comes from the measured buildings **in the same square
   kilometre**: their median storey count. So a village of bungalows comes out
   as bungalows and a street of tenements as tenements, and the number is a
   statement about the neighbourhood rather than one constant applied to a
   Neapolitan alley and a Kansas warehouse alike. Where the square has nothing
   measured at all it falls back to the running median of everywhere measured
   so far; a bare two storeys is only reached where OSM has recorded nothing
   measurable for miles.

   That is a different thing from inventing a road: the survey says a building
   stands here and a building has height whether or not anyone tagged it, so
   only the measurement is estimated, never the existence.
   **Settings → World → Only build what the data measures** refuses the
   estimate and raises only what is measured; expect sparse cities. The status
   readout says what share was measured either way.

   Colour is never invented either. A roof reads the aerial photograph at
   every corner of its own footprint, so what you see on it is the picture of
   that roof stretched over that roof — half slate and half moss comes out
   half slate and half moss, and a terrace is not one flat swatch. Walls take
   the roof's hue desaturated, because nothing photographs a wall from above.
   No random tint: every colour on a building comes off the photograph of that
   building.

   Roads at ground level are deliberately **not** drawn. They are already in
   the satellite image draped over the terrain, so a ribbon on top would only
   re-draw what is there — and OSM's centreline never lines up exactly with the
   road in the photograph, so you would get two roads slightly apart. Grass,
   car parks and fields are the same: surface, not structure. Bridges are the
   exception and the reason the distinction matters: the imagery is projected
   flat, so a viaduct appears painted onto the valley floor it is meant to be
   spanning. That deck is real height the picture cannot express, so it gets
   real geometry — lifted by its OSM `layer`, with an underside.
3. **The aerial photograph**, where the survey is silent. Green is vegetation,
   grey and rough is rock — and roofs take their actual colour from the picture
   of that exact roof, so terracotta in Tuscany is terracotta. A photograph of
   a forest is evidence of a forest; this is a coarser source than a survey and
   it is used only where there is no survey.
4. **Generated**, and only then. This list is nearly empty now, and that is
   the point of keeping it: building interiors were on it and were removed —
   an invented staircase inside a real address is exactly what this list exists
   to prevent — and so was the whole-world generator. Three things are left, and
   none of them moves ground or places an object:

   - **The daylight.** Sun position, sky colour, haze and cloud shadow are
     computed from where you are and what time it is. The photograph was taken
     in whatever light it was taken in; this is the light you are looking at
     it in. With **Best graphics** on it is worked out rather than chosen: the
     sky is sunlight scattered by the standard atmosphere, for the height of
     the sun and your own, and far ground fades into that same sky. While the
     sun is low the ground takes its colour, and mountains throw the shadows
     their measured heights throw. Under a high sun the photograph is drawn
     exactly as it is.
   - **The outline of each cloud, and of each wave.** How much of the sky is
     covered, the rain and the wind are the weather's. Nobody publishes the
     shape of a cloud or a picture of the sea this second, so those are made
     up: clouds you can fly round with Best graphics on, a flat sheet with it
     off, and waves as steep as that wind has been measured to raise. Waves go
     only where the photograph shows water, and the water's own colour is the
     photograph's.
   - **Snow, where it is lying.** Whether there is any and how deep are read
     off the live weather service for where you are, and from there up and
     down the hill at the rate it gets deeper with height; high up, or on bare
     ground with hills round it, a ring of places about you says where it
     starts. Where the service cannot be reached it is where snow lies in an
     ordinary year at that latitude and month. It lies on ground that is not
     too steep, never on the sea or a roof, and it is drawn no deeper than
     45 cm however deep it is. What is made up is the grain of it and your own
     tracks. Satellite mosaics are stitched from whatever was cloud-free, which
     is usually summer, so a January alp photographs green; this is the one
     seasonal thing the imagery cannot say for itself. Turn the whole of it off
     with **Settings → World → Real snow** if you would rather see only the
     picture.

   The crown-scale noise that used to be on this list is gone. Woodland relief
   now reads the crowns off the photograph itself — a high-pass of the picture
   at crown scale — because a noise field cannot line up with actual trees
   however well it is tuned, and not lining up is what made it read as a
   pattern on the ground rather than a pattern of trees.

What never happens is something invented standing in for something real: no
tree where the picture says bare rock, no relief invented under real imagery,
no made-up texture over a real photograph, and no invented coastline painted
across measured ground.

#### Where generated art is allowed

There are AI-generated textures in `assets/`, and exactly one rule governs
them: **nothing generated may stand in for real map data.**

Trees take their colour from the satellite image over the ground they stand on.
What is there is the jacket, trousers, wings and rocket, which dress *you* — no
provider on Earth publishes a photograph of your character, so there is nothing
for them to displace, and they are drawn in every mode. The
manifest keeps the two groups in separate blocks and `selftest.mjs` checks that
the gate on one and the absence of a gate on the other both survive.

The single-file build ships no assets folder at all. It asks the published site
for one at startup and falls back to flat colour when there is no network or the
host is blocked, so it is a little plainer offline and weighs a lot less either
way.

Above that there is weather — cloud cover, wind, and rain or snow as it is where
you are right now, from the live weather service: if it is snowing there, it is
snowing here. Where that cannot be reached they come from the same climate model
as the temperature readout, for the place and month you are in. That is a
climatology, not a forecast: the doldrums are cloudy, the subtropics are not,
and Antarctica is overcast and bone dry.

### How the world is put together

- **Terrain** is a mercator quadtree streamed around the camera. Tiles subdivide
  by distance, carry a dropped skirt to hide LOD seams, and bend down by
  `d²/2R` in the vertex shader so the horizon actually curves.
- **Elevation** is a separate, shallower pyramid (real DEM tiles stop around zoom
  15), sampled as a field rather than per-tile, so ground collision and the mesh
  always agree even mid-stream.
- **Street-level photography** fades in when you are near a capture point, near
  the ground and moving slowly, and fades out when you take off — which is
  exactly when a static photo would start to look wrong. Google's flat 90°
  faces are re-projected into an equirectangular strip in the worker first.
- **Buildings** are real OpenStreetMap footprints, extruded to their tagged
  height and capped with a roof the colour the aerial photograph says it is.
  They are solid: nobody publishes interior geometry for the whole planet, so
  there is nothing real to put inside them.

### Keeping it smooth

Every fetch, image decode and elevation unpack happens in a web worker. Mesh
building has a millisecond budget per frame. Texture requests are re-prioritised
every frame from what the camera wants *now*, so flying fast cancels the tiles
you flew past. A tile with no texture yet borrows its parent's with a UV window
instead of popping in as a hole. And the render scale adapts between 55% and
100% to hold your frame-rate target, which you can turn off in
**Settings → Graphics** along with render distance, maximum zoom, mesh detail,
field of view and the rest.

What costs nothing to leave out is left out. Each square of ground is drawn by
the smallest shader that holds everything it can show, so a mountain does not
pay for the sea and the far side of the valley does not pay for your footprints.
Clouds are drawn in the parts of the screen where a cloud could be seen over the
hills, falling snow only as far as it is big enough to show, and your trail is
painted again only where it changed. On arrival what you are looking at is asked
for first, and your own body, the shaders and the far hills are put together a
piece at a time between frames. None of it changes the picture.

---

## Settings

Providers · Graphics · Controls (including full key rebinding) · Player ·
World · Minimap & HUD · Online · Data.

Notable ones: metric or imperial units, whether random teleport may drop you at
sea, whether it goes anywhere on Earth or stays within a distance of you, time of
day (live, noon, golden hour, night, or a custom hour), and how far exploring
reveals the map.

**Providers → Test providers** knocks on every door. It fetches one real tile
from each provider, where you are standing, using whatever keys you have saved,
and reports what came back — a size and a time for the ones that answer, the
exact credential that is missing for the ones that need an account, and "does
not cover where you are standing" for a single-country product asked about the
wrong country. Each is asked at a zoom it actually publishes. It exists because
"this provider is broken" and "this provider needs an account you have not
given it" look identical from inside the game, and one tile each is a rounding
error against anybody's quota.

Three settings decide things for you rather than asking, and all three are on
by default. **Ground detail** is set to whatever the provider actually serves
rather than to a number — the streamer works that out by watching which zoom
levels answer and which only ever 404, so "as sharp as possible" means what it
says whichever provider you are on. **Render distance** finds its own: it
pushes the horizon out while there is headroom and pulls it in the moment there
is not, up to 2048 km. And the **graphics preset** is chosen by measuring.

The three sit in a fixed order, cheapest thing to give up first: pixels, then
how much world there is, then how good all of it looks. The render scale never
goes below three quarters, because a world drawn small and stretched back up is
a different, worse-looking game; past that floor the horizon comes in, and only
when there is no horizon left to give does the preset move a step — quickly
downwards, slowly back up, and slower again each time a step up has not held.
Only time spent going somewhere counts towards a step up, as standing still
proves nothing.
A step up that is clearly too much is taken back after four seconds, and **Best
graphics** and Ultra go sooner than a level below them would: they are the same
world drawn finer, so they are for a machine with the time to spare.
The first of those steps down from High is **Best graphics** and the last one
back is too, unless you have switched it yourself. It says so when it does, and
picking one by hand takes it from there.

**Best graphics**, in **Settings → Graphics**, is the most realistic picture of
Earth the game can draw: a sky and haze worked out from the air itself, golden
light and mountain shadows while the sun is low and an even grey under a covered
sky, clouds with a shape to them that you can fly between and over, water that
moves, mirrors the sky and glitters, and people and cities lit by the same light
as the ground. High and Ultra switch it on and Low and Medium switch it off, and
you can change it at any of them. Off, everything is drawn as it was before
there was such a thing, for what it cost then. The other worlds have their own
skies and are not touched by it.

**Escape pauses.** Any menu stops the world — movement, timers and the burn on
a firework all freeze — while the frame is still drawn and tiles keep arriving,
so the ground has finished loading by the time you close it. On a server
nothing pauses: the world is everyone's, and its clock with it.

**Online** has everyone's discoveries and paths on your maps, friend
notifications, accepting teleports, party invites or friend requests
automatically, party voice, the locator bar, name tags, and proximity voice —
off, push to talk, or always on — with its volume. **Controls** has every key,
plus Do a Barrel Roll flight (off by default) and the controller's look speed,
inverted look and vibration.

Everything lives in this browser's local storage — settings, key bindings,
explored ground, waypoints, paths and your last position, each world's kept
apart from the others'. **Settings → Data** exports and imports all of it as a
JSON file, and clears any of it. On a server, your exploring is kept by the
server instead, and never mixed into your own save.

---

## Checking it works

```sh
npm run check               # build the single files, then check.mjs and selftest.mjs
node tools/check.mjs        # parse every module, verify every import resolves
node tools/selftest.mjs     # the maths and the rules, headlessly (run after a build)
node tools/servertest.mjs   # the multiplayer server, driven by bots over real WebSockets
node tools/guesttest.mjs    # guests, CrazyGames logins, tags, reports and ad pauses
node tools/onlinecheck.mjs  # two real browsers on one server: sign-up, chat, teleports, a sword fight
node tools/flightcheck.mjs  # honest flying on every world, judged by the server's speed checks
node tools/padcheck.mjs     # a game controller and an emulated VR headset, in a real browser
```

`tools/selftest.mjs` runs headlessly and covers the pure maths and the rules —
mercator round-trips, the local frame's tile geometry, the glide and rocket
integrators, the seasonal temperature curve, the water classifier, explored
ground and how the maps draw it, the cheat code, the auto-travel steering
laws, the controller's sticks and the headset's placement. `onlinecheck.mjs`
and `padcheck.mjs` drive a real browser, so they need Playwright's Chromium
(`npm install`, then `npx playwright install chromium`); they leave their
screenshots in `shots/`, which is not kept in the repository.

---

## Layout

```
index.html          the page
styles/main.css     the whole interface
serve.mjs           dependency-free static server
src/
  main.js           entry point and browser capability check
  game.js           wiring, frame loop, teleports, re-anchoring
  core/             settings, key bindings, units, storage, maths, perf, cheats
  geo/              mercator, the local world frame, sun, climate, geocoding, water,
                    the worlds, their orbits and their place names
  tiles/            provider registry, worker, imagery streamer, elevation field
  world/            terrain quadtree, shaders, sky, weather, scenery, buildings,
                    panorama, teleport; the snow you walk in; and Best graphics:
                    the air, clouds, waves, rain and the shadows of mountains
  player/           state, walking and collision, elytra physics, autopilot, avatar
  camera/           camera rig, freecam, input and mouse modes, game controllers, VR
  ui/               HUD, minimap, world map, settings, cheats, help, waypoints,
                    exploration, touch controls, online panel, chat, players,
                    teleport menu, worlds, the startup screen
  net/              wire protocol, connection, other players, voice
server/             the multiplayer server (Node, no dependencies) — see HOSTING.md
assets/             optional generated textures and models — the player's kit only
                    (+ manifest)
tools/              the checks: check.mjs, selftest.mjs, servertest.mjs, onlinecheck.mjs,
                    flightcheck.mjs, padcheck.mjs (with vendor/iwer.min.js, Meta's WebXR
                    emulator, MIT, for that test alone); the build: bundle.mjs and
                    online.mjs; shots.mjs for screenshots; the generators for the star
                    catalogue, the place names and the land grid; and the scripts the
                    player model and its kit were made with (model, rawmodel,
                    bake-body, glb-*.py)
vendor/three/       three.js (MIT), vendored so there is nothing to install
Dockerfile, fly.toml, render.yaml
                    ready-made server deployments — see HOSTING.md
.github/workflows/  publishes the game to GitHub Pages on every push to main
HOSTING.md          running a server: setup, configuration, accounts, admins, anti-cheat
THIRD-PARTY.md      every map provider and asset, with its terms and credits
```

---

## Licence

**Not open source**, but you may publish it. TerraGlide is under the TerraGlide
Restricted Source Licence: source-available for reading and private use, and you
are free to host it, put it on a game site or mirror the repository **as long as
the credit "TerraGlide by Eabusham2" is visible with it**. If the publication
makes money in any way — ads, sponsorship, donations, a paywall — a clickable
link to <https://github.com/Eabusham2/TerraGlide> has to sit next to that credit.

Selling it, licensing it on, or bundling it into another product still needs
written permission, and none of it grants you any rights to anybody's map data.
Read `LICENSE` in full.

three.js keeps its own MIT licence (`vendor/three/LICENSE`), and every map
provider keeps theirs (`THIRD-PARTY.md`).

## Not for navigation

The world here is an approximation stitched from third-party imagery and a
simplified earth model. Do not use it to navigate anything.

## Search keywords (ignore)

`browser-game`, `exploration-game`, `first-person`, `flight-game`, `elytra`, `gliding`,
`multiplayer`, `threejs`, `webgl`, `javascript`, `html5`, `webxr`,
`virtual-reality`, `gamepad`, `touch-controls`, `planetary-exploration`, `moon`, `mars`,
`satellite-imagery`, `terrain-tiles`, `elevation-data`, `openstreetmap`, `geospatial`, `photogrammetry`,
`3d-tiles`, `minimap`, `waypoints`, `proximity-voice`, `websocket`, `nodejs`,
`self-hosted`, `single-file`, `earth-exploration`, `terrain-rendering`, `rocket-boost`, `world-map`
