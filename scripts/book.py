#!/usr/bin/env python3
"""Reads a book's spec (books/{id}/book.yaml, format in docs/BOOK-SPEC.md) and returns one plain object.
Python:  from book import load; b = load('alice')
Shell:   python3 scripts/book.py alice   writes .build/books/alice.json (the copy the JavaScript loader reads) and prints one line.
Content files named in the spec (picture titles, hub quotes) are read in, so both languages see the same object."""
import json, os, sys
import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

def books():
    d = os.path.join(ROOT, 'books')
    return sorted(n for n in os.listdir(d) if os.path.exists(os.path.join(d, n, 'book.yaml')))

def load(book_id):
    spec = yaml.safe_load(open(os.path.join(ROOT, 'books', book_id, 'book.yaml'), encoding='utf-8'))
    assert spec['id'] == book_id, f"books/{book_id}/book.yaml has id {spec['id']}"
    def read(rel):
        p = os.path.join(ROOT, rel) if rel else ''
        if not (rel and os.path.exists(p)): return None
        f = open(p, encoding='utf-8')
        return yaml.safe_load(f) if p.endswith(('.yaml', '.yml')) else json.load(f)
    spec['_content'] = {
        'picture_titles': read((spec.get('pictures') or {}).get('titles')),
        'hub_quotes': read((spec.get('quotes') or {}).get('hub')),
        'back_matter_facts': read((spec.get('back_matter') or {}).get('facts')),
    }
    return spec

# Helpers the scripts share, so none of them types a book's paths or words.
def current():
    """The book this run is for: BOOK=<id>, default alice (the same rule as the engine's loader)."""
    return load(os.environ.get('BOOK', 'alice'))

def manifest_path(b):
    """The engine's full-book manifest: pages, plates, rows (one per unit)."""
    return os.path.join(ROOT, '08-templates', 'output-full', b['id'], 'manifest.json')

def work(b, rel):
    """Where a build step reads or writes a book's working file. Alice's stay where they always were (no build_dir);
    a newer book keeps the same layout under its build_dir, so no book overwrites another's."""
    return os.path.join(ROOT, b.get('build_dir') or '', rel)

def text_dir(b):
    return os.path.join(ROOT, b['source']['text']['dir'], 'chapters')

def unit(b, cap=False):
    """The word for a book's main division ('chapter', 'stave'); cap=True for 'Chapter'."""
    u = b['structure']['unit']; return u[:1].upper() + u[1:] if cap else u

def front_id(f):
    """Short id the grid and quotes use for a front-matter section ('Poem' for kind poem)."""
    return f['kind'].capitalize()

def front_label(f):
    """Reader-facing name of a front-matter section in sentence case ('Prefatory poem')."""
    return f.get('label', f['kind']).capitalize()

def promise(b, platform='default'):
    p = b['structure']['promise']; return p.get(platform, p['default'])

def seq(b, platform):
    return b['channels']['accounts'][platform]['seq']

if __name__ == '__main__':
    ids = sys.argv[1:] or books()
    out = os.path.join(ROOT, '.build', 'books'); os.makedirs(out, exist_ok=True)
    for i in ids:
        json.dump(load(i), open(os.path.join(out, i + '.json'), 'w', encoding='utf-8'), ensure_ascii=False, default=str)
    print('books ' + ' '.join(ids))
