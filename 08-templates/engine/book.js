// Loads a book from its spec (books/{id}/book.yaml) in the shape the engine and the scripts around it use.
// The spec is read by scripts/book.py, so Python and JavaScript see the same object. BOOK=<id> picks the book; default alice.
const path = require('path'), fs = require('fs'), { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const pad = n => String(n).padStart(2, '0');

function spec(id) {
  const src = path.join(ROOT, 'books', id, 'book.yaml'), out = path.join(ROOT, '.build', 'books', id + '.json');
  const dir = path.dirname(src), newest = Math.max(...fs.readdirSync(dir).map(f => fs.statSync(path.join(dir, f)).mtimeMs));   // the spec or any content file beside it
  if (!fs.existsSync(out) || fs.statSync(out).mtimeMs < newest) execFileSync('python3', [path.join(ROOT, 'scripts', 'book.py'), id], { stdio: 'ignore' });
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

function load(id = process.env.BOOK || 'alice') {
  const s = spec(id), st = s.structure, ill = Object.values(s.illustrators)[0], acc = s.channels.accounts || {}, pic = s.pictures || {};
  const json = rel => rel ? JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')) : null;
  const src = path.join(ROOT, s.source.text.dir);
  const units = Array.from({ length: st.units.count }, (_, i) => ({ file: st.units.file.replace(/\{nn\}/g, pad(i + 1)), kind: st.unit }));
  return {
    id: s.id, title: s.identity.title, shortTitle: s.identity.short_title, author: s.identity.author, year: String(s.identity.year),
    illustrator: ill.name, engraver: ill.engraver, illustrators: s.illustrators,
    illustratorNames: Object.values(s.illustrators).map(i => i.name).join(' and '),
    // Pictures: the word for one ('plate', 'picture'), the placed-picture map when the text files carry no picture lines, and the hub's picture.
    pictureWord: pic.word || 'plate', PictureWord: (pic.word || 'plate').replace(/^./, c => c.toUpperCase()),
    pictureMap: json(pic.map), hubPicture: pic.hub || null, near: json(pic.near) || {},
    misquoteNote: (s.quotes || {}).misquote_note || '', catalogue: s.catalogue, spineCode: s.spine_code,
    handle: acc.instagram.handle, hub: s.channels.hub, collection: s.identity.collection,
    sourceEdition: s.source.text.edition, contextNote: s.identity.context_note,
    src, imgDir: path.join(ROOT, s.source.pictures_dir),
    sections: [...(st.front_matter || []), ...units],
    plateTitles: s._content.picture_titles || {}, quotes: s._content.hub_quotes || [],
    footnotes: json(st.footnotes) || [],
    // Shared words and paths, so scripts around the engine never type a book's (docs/BOOK-SPEC.md rule 2).
    runningHead: s.identity.title.length > 34 ? s.identity.short_title : s.identity.title,
    unit: st.unit, Unit: st.unit[0].toUpperCase() + st.unit.slice(1),
    promise: (platform = 'default') => st.promise[platform] || st.promise.default,
    seq: platform => acc[platform].seq,
    front: (st.front_matter || []).map(f => ({ ...f, id: f.kind[0].toUpperCase() + f.kind.slice(1), label: f.label ? f.label[0] + f.label.slice(1).toLowerCase() : f.kind })),
    fullDir: path.join(ROOT, '08-templates', 'output-full', s.id),
    work: rel => path.join(ROOT, s.build_dir || '', rel),   // a build step's working file (scripts/book.py work)
    spec: s,
  };
}
module.exports = { load, spec };
