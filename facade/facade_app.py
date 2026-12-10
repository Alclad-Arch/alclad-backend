"""facade_app.py - the alclad.app side of the façade model (uploaded into your container by the worker).

The app draws a model from TWO files (its viewer is app code; no HTML page is made):
  model.json - an array, one record per line: element records {k:'el'} and mesh records {k:'m'} (integer mm)
  spec.json  - one object: header, kinds, categories (looks), finishes, specified vs ours, queries, views

This module builds both so the geometry is consistent and the files pass the app's own checks:

    from facade_app import Model
    m = Model()
    m.el('O1-G1', kind='glz', face='Office 1 · east', type='Level 1 glazing, east', ref='SK.06 [4] east elev (scaled 1:500)',
         w=10050, h=3640, codes=['FRAME', 'GL-01'], note='...', flag='query text or ""', n=(0, 0, -1))
    m.frame('O1-G1', origin=(0, 3880, 0), u=(1, 0, 0), n=(0, 0, -1), widths=[1260]*8, heights=[2680, 960],
            infill={(c, 1): 'gc01' for c in range(8)})      # a glazing suite: mullions, transoms, panes
    m.panel('O1-P1', 'ap01', 'Aluminium panel', origin=(0, 7520, 0), u=(1, 0, 0), w=1200, h=600, depth=30, n=(0, 0, -1))
    m.box(None, 'wall', 'Warehouse wall, by others', (x0, y0, z0), (x1, y1, z1))   # context (el None)
    m.write_model()                 # -> $OUTPUT_DIR/model.json  (raises with every problem listed if a check fails)
    m.write_spec(spec_dict)         # -> $OUTPUT_DIR/spec.json   (checked against the model)

AXES: millimetres. Y is UP (height above ground floor level). X and Z are plan. Pick an origin on a grid line or a
building corner and say which in the spec subtitle. u = unit direction ALONG a face in plan, n = the face's outward
normal (unit, in plan). The viewer draws metres (x 0.001); spec views are in METRES.
"""
import json, math, os

KINDS_LOOKS = ['glass', 'tint', 'gloss', 'panel', 'metal', 'seam', 'paint', 'matt', 'perf', 'louvre']


def _unit(v):
    x, y, z = (float(a) for a in v)
    L = math.sqrt(x * x + y * y + z * z)
    if L == 0:
        raise ValueError('a direction of zero length')
    return (x / L, y / L, z / L)


def _cross(a, b):
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _add(*vs):
    return tuple(sum(c) for c in zip(*vs))


def _mul(v, s):
    return tuple(c * s for c in v)


class Model:
    def __init__(self):
        self.els = []          # element records, in the order made
        self._ids = {}
        self.meshes = []       # mesh records
        self.extra = []        # anything else the skill writes (labels, lines) - kept, ignored by the viewer

    # ── elements ──
    def el(self, id, kind, face, type, ref, w, h, codes, note='', flag='', area=None, n=None, c=None, **more):
        """One scope element: a suite, window, door, panel stack, louvre bank, screen. w/h in mm (as scaled or
        dimensioned); area in m2 (default w*h). ref = the sheet(s) it comes from, and say 'scaled' when it is.
        flag = a query before pricing ('' if none). codes = the spec codes it carries (each must be in spec.spec)."""
        if not id or not kind:
            raise ValueError('an element needs id and kind')
        if id in self._ids:
            raise ValueError(f'two elements share the id {id}')
        rec = {'k': 'el', 'id': str(id), 'kind': str(kind), 'face': str(face or ''), 'type': str(type or ''), 'ref': str(ref or ''),
               'w': int(round(w or 0)), 'h': int(round(h or 0)),
               'area': round(float(area) if area is not None else (w or 0) * (h or 0) / 1e6, 2),
               'codes': [str(x) for x in (codes or [])], 'note': str(note or ''), 'flag': str(flag or '')}
        if n is not None:
            rec['n'] = [round(float(a), 3) for a in n]
        if c is not None:
            rec['c'] = [int(round(a)) for a in c]
        rec.update(more)
        self._ids[rec['id']] = rec
        self.els.append(rec)
        return rec

    # ── raw geometry ──
    def mesh(self, el, cat, t, verts, faces, w=0, h=0):
        """verts: [(x,y,z)...] mm; faces: [(i,j,k)...]. el None = context (by others)."""
        v = []
        for p in verts:
            v += [int(round(p[0])), int(round(p[1])), int(round(p[2]))]
        f = []
        for tri in faces:
            f += [int(tri[0]), int(tri[1]), int(tri[2])]
        rec = {'k': 'm', 'el': el, 'cat': str(cat), 't': str(t or ''), 'w': int(round(w)), 'h': int(round(h)), 'v': v, 'f': f}
        self.meshes.append(rec)
        return rec

    def box(self, el, cat, t, p0, p1):
        """An axis-aligned box between two corners (mm)."""
        (x0, y0, z0), (x1, y1, z1) = p0, p1
        x0, x1 = min(x0, x1), max(x0, x1)
        y0, y1 = min(y0, y1), max(y0, y1)
        z0, z1 = min(z0, z1), max(z0, z1)
        V = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
        F = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (3, 7, 6), (3, 6, 2), (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5)]
        dx, dy, dz = x1 - x0, y1 - y0, z1 - z0
        return self.mesh(el, cat, t, V, F, w=max(dx, dz), h=dy)

    def slab(self, el, cat, t, origin, u, v, w, h, depth=0.0, n=None):
        """A rectangle on any plane: origin = its bottom-left corner (mm), u and v its two edge directions, w along u,
        h along v. depth > 0 makes it a solid, pushed OUT along n (default u x v)."""
        u, v = _unit(u), _unit(v)
        n = _unit(n) if n is not None else _unit(_cross(u, v))
        a = tuple(origin)
        b, c, d = _add(a, _mul(u, w)), _add(a, _mul(u, w), _mul(v, h)), _add(a, _mul(v, h))
        if not depth:
            return self.mesh(el, cat, t, [a, b, c, d], [(0, 1, 2), (0, 2, 3)], w=w, h=h)
        off = _mul(n, depth)
        V = [a, b, c, d, _add(a, off), _add(b, off), _add(c, off), _add(d, off)]
        F = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (3, 7, 6), (3, 6, 2), (0, 4, 7), (0, 7, 3), (1, 2, 6), (1, 6, 5)]
        return self.mesh(el, cat, t, V, F, w=w, h=h)

    def panel(self, el, cat, t, origin, u, w, h, depth=0.0, n=None):
        """A vertical rectangle on a façade: origin = bottom-left as seen from outside (mm), u = along the face in plan."""
        u = _unit(u)
        return self.slab(el, cat, t, origin, u, (0, 1, 0), w, h, depth, n=n)

    def poly(self, el, cat, t, pts):
        """A flat polygon (3D points in order, mm) - triangulated by ear clipping. For shapes read off a sheet."""
        P = [tuple(float(c) for c in p) for p in pts]
        if len(P) < 3:
            raise ValueError('a polygon needs 3 points')
        # project to the polygon's best plane
        nx = ny = nz = 0.0
        for i in range(len(P)):
            a, b = P[i], P[(i + 1) % len(P)]
            nx += (a[1] - b[1]) * (a[2] + b[2]); ny += (a[2] - b[2]) * (a[0] + b[0]); nz += (a[0] - b[0]) * (a[1] + b[1])
        ax = max(range(3), key=lambda k: abs((nx, ny, nz)[k]))
        keep = [k for k in range(3) if k != ax]
        Q = [(p[keep[0]], p[keep[1]]) for p in P]
        area = sum(Q[i][0] * Q[(i + 1) % len(Q)][1] - Q[(i + 1) % len(Q)][0] * Q[i][1] for i in range(len(Q)))
        idx = list(range(len(Q)))
        if area < 0:
            idx.reverse()

        def inside(p, a, b, c):
            def s(p1, p2, p3):
                return (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1])
            d1, d2, d3 = s(p, a, b), s(p, b, c), s(p, c, a)
            return not ((d1 < 0 or d2 < 0 or d3 < 0) and (d1 > 0 or d2 > 0 or d3 > 0))
        F, guard = [], 0
        while len(idx) > 3 and guard < 10000:
            guard += 1
            for i in range(len(idx)):
                i0, i1, i2 = idx[i - 1], idx[i], idx[(i + 1) % len(idx)]
                a, b, c = Q[i0], Q[i1], Q[i2]
                if (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]) <= 0:
                    continue
                if any(inside(Q[j], a, b, c) for j in idx if j not in (i0, i1, i2)):
                    continue
                F.append((i0, i1, i2)); idx.pop(i); break
            else:
                break
        if len(idx) == 3:
            F.append(tuple(idx))
        xs, ys, zs = [p[0] for p in P], [p[1] for p in P], [p[2] for p in P]
        return self.mesh(el, cat, t, P, F, w=max(max(xs) - min(xs), max(zs) - min(zs)), h=max(ys) - min(ys))

    def frame(self, el, origin, u, n, widths, heights, face=50, depth=150, frame_cat='frame', glass_cat='gl01',
              infill=None, frame_t=None, glass_t=None, perimeter=True):
        """A glazing suite on a vertical face. origin = outside bottom-left (mm); u = along the face; n = outward normal.
        widths = column widths left to right (overall, centre to centre of mullions is fine at tender scale);
        heights = row heights bottom up. infill maps (col,row) -> a category other than glass_cat (a spandrel, a door,
        a louvre), or None to leave the cell open. Members sit `depth` deep behind the outside face; panes at half depth."""
        u, n = _unit(u), _unit(n)
        back = _mul(n, -1)
        W, H = sum(widths), sum(heights)
        ft = frame_t or f'Mullion {depth} x {face}'
        xs = [0]
        for w in widths:
            xs.append(xs[-1] + w)
        ys = [0]
        for h in heights:
            ys.append(ys[-1] + h)
        # mullions (verticals) at every column line, transoms at every row line
        for i, x in enumerate(xs):
            if not perimeter and i in (0, len(xs) - 1):
                continue
            x0 = min(max(x - face / 2, 0), W - face)
            self.slab(el, frame_cat, ft, _add(origin, _mul(u, x0), _mul(back, depth)), u, (0, 1, 0), face, H, depth, n=n)
        for j, y in enumerate(ys):
            if not perimeter and j in (0, len(ys) - 1):
                continue
            y0 = min(max(y - face / 2, 0), H - face)
            self.slab(el, frame_cat, (frame_t or f'Transom {depth} x {face}').replace('Mullion', 'Transom'),
                      _add(origin, _mul(u, 0), (0, y0, 0), _mul(back, depth)), u, (0, 1, 0), W, face, depth, n=n)
        for ci, w in enumerate(widths):
            for rj, h in enumerate(heights):
                cat = (infill or {}).get((ci, rj), glass_cat)
                if cat is None:
                    continue
                o = _add(origin, _mul(u, xs[ci] + face / 2), (0, ys[rj] + face / 2, 0), _mul(back, depth / 2))
                self.panel(el, cat, glass_t or cat, o, u, max(w - face, 1), max(h - face, 1), n=n)
        return W, H

    # ── checks: the same rules alclad.app applies before it stores a model (src/facade/facadeModel.js) ──
    def problems(self, spec=None):
        out = []
        ids = set()
        for e in self.els:
            if e['id'] in ids:
                out.append(f"two elements share the id {e['id']}")
            ids.add(e['id'])
        for m in self.meshes:
            if len(m['v']) % 3 or len(m['f']) % 3 or not m['v'] or not m['f']:
                out.append(f"a mesh of {m.get('el')} / {m['cat']} has v or f not in threes, or empty")
            elif max(m['f']) >= len(m['v']) // 3 or min(m['f']) < 0:
                out.append(f"a mesh of {m.get('el')} / {m['cat']} points at a vertex it doesn't have")
            if m['el'] is not None and m['el'] not in ids:
                out.append(f"a mesh belongs to {m['el']}, which is not an element")
        got = {m['el'] for m in self.meshes if m['el']}
        for e in self.els:
            if e['id'] not in got:
                out.append(f"element {e['id']} has no geometry")
        if spec is not None:
            kinds = spec.get('kinds') or {}
            cats = spec.get('cats') or {}
            codes = spec.get('spec') or {}
            for e in self.els:
                if e['kind'] not in kinds:
                    out.append(f"element {e['id']}: kind '{e['kind']}' is not in spec.kinds")
                for c in e['codes']:
                    if c not in codes:
                        out.append(f"element {e['id']}: code '{c}' is not in spec.spec")
            for cat in sorted({m['cat'] for m in self.meshes}):
                c = cats.get(cat)
                if not c:
                    out.append(f"category '{cat}' is not in spec.cats (give it a label and a look)")
                elif c.get('look') not in KINDS_LOOKS:
                    out.append(f"spec.cats['{cat}'].look must be one of {KINDS_LOOKS}")
                elif c.get('finish') and c['finish'] not in (spec.get('finishes') or {}):
                    out.append(f"spec.cats['{cat}'].finish '{c['finish']}' is not in spec.finishes")
            for code, lst in (spec.get('options') or {}).items():
                for o in lst or []:
                    if o.get('st') not in ('match', 'near', 'gap', 'alt'):
                        out.append(f"spec.options['{code}']: st must be match, near, gap or alt")
            for k, vw in (spec.get('views') or {}).items():
                if not (isinstance(vw.get('pos'), list) and isinstance(vw.get('target'), list)):
                    out.append(f"spec.views['{k}'] needs pos and target (metres)")
            for key in ('title', 'subtitle', 'kinds', 'cats', 'spec', 'queries', 'snapshot'):
                if not spec.get(key):
                    out.append(f"spec.{key} is missing")
        return out

    def _out(self, name):
        d = os.environ.get('OUTPUT_DIR') or '.'
        os.makedirs(d, exist_ok=True)
        return os.path.join(d, name)

    def model_records(self):
        cnt = {}
        for m in self.meshes:
            if m['el']:
                cnt.setdefault(m['el'], {}).setdefault(m['cat'], 0)
                cnt[m['el']][m['cat']] += 1
        for e in self.els:
            e['parts'] = cnt.get(e['id'], {})
        return self.els + self.meshes + self.extra

    def write_model(self, spec=None, path=None):
        bad = self.problems(spec)
        if bad:
            raise ValueError('model.json NOT written:\n- ' + '\n- '.join(bad[:60]))
        recs = self.model_records()
        p = path or self._out('model.json')
        with open(p, 'w', encoding='utf-8') as f:
            f.write('[\n' + ',\n'.join(json.dumps(r, ensure_ascii=False, separators=(',', ':')) for r in recs) + '\n]\n')
        return p

    def write_spec(self, spec, path=None):
        bad = self.problems(spec)
        if bad:
            raise ValueError('spec.json NOT written:\n- ' + '\n- '.join(bad[:60]))
        p = path or self._out('spec.json')
        with open(p, 'w', encoding='utf-8') as f:
            json.dump(spec, f, ensure_ascii=False, indent=1)
        return p

    def summary(self, spec=None):
        """m2 and count by kind - the first lines of the reconciliation note."""
        by = {}
        for e in self.els:
            b = by.setdefault(e['kind'], [0, 0.0])
            b[0] += 1; b[1] += e['area']
        kinds = (spec or {}).get('kinds') or {}
        return '\n'.join(f"{(kinds.get(k) or {}).get('label', k)}: {n} elements, {a:.1f} m2" for k, (n, a) in by.items())
