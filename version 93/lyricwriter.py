#!/usr/bin/env python3
"""
lyricwriter: a small rule-based songwriter (no AI model, no numpy).

Turns a one-line idea into a structured, rhymed lyric sheet with [Verse], [Pre-Chorus],
[Chorus], [Bridge] tags, ready for the AI engine. Lines are hand-written and grouped into
rhyme families, so couplets really rhyme. It is a draft tool: edit the result, or paste
your own lyrics for the best songs.

    python lyricwriter.py "summer road trip with my best friend" --seed 4
"""
import argparse, random, re

# ---- rhyme families: every line in a family ends on a word that rhymes with the others.
# {t} is replaced by a theme word taken from your idea (or a default for the mood).
FAMILIES = {
    "ight": ["Dancing with {t} in the pale moonlight", "Nothing feels wrong when you hold me tight",
             "We were chasing {t} until the morning light", "Every little shadow turns to light",
             "I'd cross the world just to make it right", "Tell me it's all gonna be alright"],
    "ay": ["I'm not afraid of {t} anymore, I'm here to stay", "Let the whole world melt away",
           "Every little word you say", "We were never meant to fade away",
           "Take my hand, we'll find our way", "Chasing {t} through another day"],
    "ain": ["Dancing with {t} in the falling rain", "Wouldn't change a thing, I'd do it all again",
            "Learning how to live without the pain", "Every tear is a story that will remain",
            "Breaking free from every chain", "Even when it's hard, I won't complain"],
    "ome": ["Something about {t} still feels like home", "I don't wanna be alone",
            "Every road I walk leads back to home", "Hearts like ours were never made of stone",
            "Tell me that you're not alone", "I can feel {t} in my bones"],
    "ee": ["Close your eyes and let it be", "Running toward {t} like we're free",
           "Out here under the open sea", "There's nobody else I'd rather be",
           "Show me everything I can't see", "You were always meant for me"],
    "ound": ["Feel the heartbeat of {t} in every sound", "Lift me up off the ground",
             "Everything I lost I found", "Spinning with {t} round and round",
             "Wherever you are, I'll be around", "Silence is the loudest sound"],
    "eam": ["Living out {t} like a dream", "Nothing's ever quite what it seems",
            "Floating down a silver stream", "Wake me up, it's more than it seems",
            "Chasing {t} in the golden gleam", "Every moment shines like a dream"],
    "eart": ["I carry {t} deep in my heart", "Tearing everything apart",
             "Every ending is a start", "Even miles can't keep us apart",
             "You were always my favorite part", "Let the music be the start"],
    "old": ["Turning all of {t} to gold", "Wrapped in the silence and the cold",
            "Hold me, never let me go, hold", "Every story that was never told",
            "I'm too young to feel this old", "Burning bright and growing bold"],
    "ime": ["Dancing with {t} one more time", "Every moment feels like a perfect rhyme",
            "We've got nothing but time", "Mountains we were meant to climb",
            "Wish I could rewind the time", "Hear the midnight church bells chime"],
    "ow": ["Tell me all the things you know", "Let the music take us slow",
           "Watch {t} start to glow", "Wherever the wind may blow",
           "I'll follow you wherever you go", "Let the whole world see us glow"],
    "ear": ["I can feel {t} so near", "Whisper that you're here", "Nothing left to fear",
            "Every dream has been so clear", "Waiting for {t} all year", "Wipe away the tear"],
    "ide": ["Sitting here right by your side", "Let the wind and the water be our guide",
            "Take a ride with {t} on the tide", "Nothing left to hide",
            "Open arms and open wide", "Stay with me, stay by my side"],
    "ire": ["Chasing {t} higher and higher", "Burning like a fire", "Everything I desire",
            "Pull me from the wire", "Raise your voice a little higher", "Tell me you can feel the fire"],
}
# lines grouped by mood bias (which families sound right)
MOOD_FAMILIES = {
    "sad": ["ain", "old", "ear", "eart", "ome", "ay"],
    "dark": ["ight", "old", "ain", "ear", "ire", "ound"],
    "chill": ["ow", "eam", "ee", "ide", "ay", "ime"],
    "energetic": ["ire", "ight", "ound", "ay", "ow", "ide"],
    "happy": ["ay", "ee", "ime", "ight", "ide", "eam"],
    "neutral": list(FAMILIES),
}
HOOKS = {
    "sad": ["Don't let me fall apart", "I miss you in the rain", "Say goodbye, but stay", "We'll never be the same"],
    "dark": ["We run into the night", "Hold on, the storm is here", "Burn it all down", "Lost in the shadows"],
    "chill": ["Let it all drift by", "Slow down, breathe it in", "We're floating", "Take it easy"],
    "energetic": ["We're on fire", "Turn it up, let it ride", "Nothing's gonna stop us now", "Run, run, run"],
    "happy": ["We're alive tonight", "Sing it with me", "Feels like summer", "Dancing in the sun"],
    "neutral": ["Hold on to this feeling", "This is our song", "Take me there", "We were here"],
}
DEFAULT_THEME = {"sad": ["the rain", "the silence", "your memory"], "dark": ["the night", "the shadows", "the storm"],
                 "chill": ["the morning", "the coffee", "the daydream"], "energetic": ["the fire", "the thunder", "the highway"],
                 "happy": ["the sunshine", "the summer", "the music"], "neutral": ["tonight", "the dream", "the light"]}
MOODS = [(("sad", "rain", "lonely", "cry", "miss", "heartbreak", "melanc", "blue", "goodbye", "lost"), "sad"),
         (("dark", "storm", "shadow", "midnight", "haunt"), "dark"),
         (("chill", "lofi", "lo-fi", "calm", "relax", "study", "coffee", "sunday", "slow"), "chill"),
         (("energetic", "rock", "run", "fight", "power", "fire", "hype", "workout", "party"), "energetic"),
         (("happy", "summer", "sun", "dance", "joy", "love", "road", "trip", "friend", "celebrat"), "happy")]
STOP = set("a an the and or of to in on for with my your our is are was be it this that at by from as i you we me "
           "song songs about make create write music lyrics lofi pop rock piano guitar drums bass synth beat beats vibe "
           "style genre vocals female male voice acoustic electric slow fast upbeat best good great new old big little really very "
           "just some trip road friend friends feeling feelings".split())
STRUCTURES = {
    "short": ["Verse 1", "Chorus", "Verse 2", "Chorus"],
    "standard": ["Verse 1", "Pre-Chorus", "Chorus", "Verse 2", "Pre-Chorus", "Chorus", "Bridge", "Chorus"],
    "long": ["Verse 1", "Pre-Chorus", "Chorus", "Verse 2", "Pre-Chorus", "Chorus", "Bridge", "Verse 3", "Chorus", "Outro"],
}


def detect_mood(text):
    t = text.lower()
    for words, mood in MOODS:
        if any(w in t for w in words):
            return mood
    return "neutral"


def themes(idea, mood):
    toks = []
    for w in re.findall(r"[a-zA-Z]{3,}", idea.lower()):
        if w in STOP or any(w.startswith(k) for words, _ in MOODS for k in words if len(k) > 3 and w == k):
            continue
        if w.endswith(("ing", "ly", "ful", "ous", "ed")):
            continue
        toks.append("the " + w if not w.startswith("my") else w)
    seen, out = set(), []
    for t in toks:
        if t not in seen:
            seen.add(t)
            out.append(t)
    return (out[:3] + DEFAULT_THEME[mood])[:4]


def make_title(idea, lyrics=""):
    toks = [w for w in re.findall(r"[A-Za-z']{3,}", idea) if w.lower() not in STOP]
    if toks:
        return " ".join(w.capitalize() for w in toks[:3])
    for line in lyrics.splitlines():
        line = line.strip()
        if line and not line.startswith("["):
            return " ".join(line.split()[:4]).strip(",.!?").title()
    return "Untitled Song"


def write_lyrics(idea, seed=None, structure="standard", mood=None):
    rng = random.Random(seed if seed is not None else random.SystemRandom().randrange(1 << 30))
    mood = mood or detect_mood(idea)
    th = themes(idea, mood)
    pool = list(MOOD_FAMILIES[mood])
    used = set()

    def line(fam):
        opts = [l for l in FAMILIES[fam] if l not in used] or FAMILIES[fam]
        plain = [l for l in opts if "{t}" not in l]
        if plain and rng.random() < 0.55:      # keep the theme word to a few lines
            opts = plain
        l = rng.choice(opts)
        used.add(l)
        return l.format(t=rng.choice(th)).replace("  ", " ")

    def couplet(fam):
        return [line(fam), line(fam)]

    def families(n):
        picks = rng.sample(pool, min(n, len(pool)))
        while len(picks) < n:
            picks.append(rng.choice(pool))
        return picks

    hook = rng.choice(HOOKS[mood])
    cf = families(2)
    chorus_cache = []
    sections = []
    for name in STRUCTURES.get(structure, STRUCTURES["standard"]):
        base = name.split()[0]
        if base == "Verse":
            a, b = families(2)
            lines = couplet(a) + couplet(b)
        elif base == "Pre-Chorus":
            lines = couplet(families(1)[0])
        elif base == "Chorus":
            if not chorus_cache:
                chorus_cache = couplet(cf[0]) + [hook, line(cf[1])]
            lines = chorus_cache
        elif base == "Bridge":
            lines = couplet(families(1)[0])
        else:  # Outro
            lines = [hook, hook]
        sections.append((name, lines))
    text = "\n\n".join(f"[{n}]\n" + "\n".join(ls) for n, ls in sections)
    return dict(title=make_title(idea, text), lyrics=text, mood=mood, structure=structure,
                note="Template-based draft. Edit it, or paste your own lyrics for the best songs.")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("idea")
    ap.add_argument("--seed", type=int)
    ap.add_argument("--structure", default="standard", choices=list(STRUCTURES))
    a = ap.parse_args()
    r = write_lyrics(a.idea, a.seed, a.structure)
    print(f"# {r['title']}  (mood: {r['mood']})\n\n{r['lyrics']}")
