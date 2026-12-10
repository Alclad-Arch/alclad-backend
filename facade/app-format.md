# The façade model in alclad.app: model.json + spec.json

The app draws a tender scope model from two files on the job. Its viewer does what the skill's tender-template page does
(real parts, glass, sun and shadow, click an element, scope tiles, Specified vs ours, queries, schedule CSV), so
everything the template held as JavaScript data goes into these two files instead. Build them with `facade_app.py`.

## model.json: an array, one record per line

Element: one scope item a person would point at (a glazing suite, a window, a door, a panel stack, a louvre bank, a
screen, a soffit).

    {"k":"el","id":"O1-G1","kind":"glz","face":"Office 1 · east","type":"Level 1 glazing, east",
     "ref":"SK.06 [4] east elev, SK.09 [3] plan (scaled 1:500)","w":10050,"h":3640,"area":36.58,
     "codes":["FRAME","GL-01","GC-01","PC-FRAME"],"note":"...","flag":"query before pricing, or empty",
     "n":[0,0,-1],"parts":{"frame":12,"gl01":8}}

- `id` unique; use the drawing's marks where they exist (W.EX03), else make clear ones (O1-G1 = office 1, glazing 1).
- `kind` a key of spec.kinds (glz, door, int, pnl, sof, lvr, scr ... as the job needs).
- `w`, `h` mm; `area` m² (face area, not a priced takeoff). `ref` the sheet + view, "scaled" when scaled.
- `codes` the spec codes this element carries; every one must be a key of spec.spec.
- `n` outward normal (optional). `parts` is filled in by facade_app.py.
- Extra fields (office, lvl, sub ...) are kept and ignored.

Mesh: the geometry, integer millimetres. Y is up; X and Z are plan.

    {"k":"m","el":"O1-G1","cat":"frame","t":"Mullion 150 x 55","w":55,"h":3640,"v":[x,y,z,...],"f":[i,j,k,...]}

- `el` the element it belongs to, or null for context by others (walls, slab, roof, the interior stand-in).
- `cat` a key of spec.cats; it sets the look and colour. `t` the part's name shown on hover; `w`/`h` its size.
- Every element needs at least one mesh.

## spec.json: one object

    {
      "title": "7xxx Job · façade scope",
      "subtitle": "How it was built: IFC or 2D, what is scaled, where the origin is, what is indicative.",
      "meta": [["Principal", "..."], ["Drawings", "Architect, Rev 4, 7 Dec 2026"], ["Pricing due", "..."]],
      "kinds": {"glz": {"label": "External glazing suites", "pkg": "Glazing"}, "pnl": {"label": "Aluminium panels", "pkg": "Aluminium panels"}},
      "kindOrder": ["glz", "pnl"],
      "cats": {"frame": {"label": "Frame member", "look": "metal", "finish": "PC-FRAME"},
               "gl01": {"label": "GL-01 vision glass", "look": "glass"},
               "wall": {"label": "Wall, by others", "look": "matt", "hex": "#f4f3ee"}},
      "finishes": {"PC-FRAME": {"name": "Duratec Zeus Monument", "code": "", "hex": "#35383a"}},
      "spec": {"GL-01": {"t": "Vision glass", "src": "PPR cl. 9.2; finishes schedule GL-01",
                         "l": ["what the architect specifies, one line each, with the sheet"]}},
      "codeOrder": ["FRAME", "GL-01"],
      "options": {"GL-01": [{"n": "library item name exactly as the library has it", "from": "Glass types, Viridian",
                             "r": "$145/m²", "st": "near", "d": "one-line reason"}]},
      "queries": ["general queries before pricing, one string each"],
      "views": {"3d": {"label": "3D", "pos": [395, 85, -150], "target": [170, 4, 30]},
                "e": {"label": "East", "pos": [146, 26, -545], "target": [146, 6, 0]}},
      "snapshot": "alclad.app library, read live 11 Dec 2026"
    }

- `cats[*].look`: glass, tint, gloss, panel, metal, seam, paint, matt, perf, louvre. Colour: the cat's `hex`, else its
  `finish`'s hex, else a neutral for the look. Pick hexes that read in both light and dark themes.
- `options[code]`: 1-4 suggested library options, best first. `st`: match | near | gap | alt. Status is by product name
  and size only (the library holds no SHGC / U-value / wind data) - say so in the subtitle or a query.
  A code with nothing suitable in the library: one option with st "gap" saying what's missing.
- `views`: camera positions in METRES (model mm x 0.001). Give a 3D view and one per elevation that matters.
- `queries`: the general ones; element flags are listed beside them automatically.
