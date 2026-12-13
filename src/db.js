import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE indexes (
      name        TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      weights     TEXT NOT NULL,
      facets      TEXT NOT NULL DEFAULT '[]',
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );

    CREATE TABLE documents (
      rowid      INTEGER PRIMARY KEY AUTOINCREMENT,
      index_name TEXT NOT NULL REFERENCES indexes(name) ON DELETE CASCADE,
      id         TEXT NOT NULL,
      title      TEXT NOT NULL,
      body       TEXT NOT NULL DEFAULT '',
      tags       TEXT NOT NULL DEFAULT '[]',
      attrs      TEXT NOT NULL DEFAULT '{}',
      url        TEXT,
      source     TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (index_name, id)
    );
    CREATE INDEX documents_index_updated ON documents (index_name, updated_at DESC, rowid DESC);

    -- Full-text index over folded copies of title, body and tags (see TextFold): case, diacritics and
    -- Turkish dotted/dotless i are folded before indexing and before matching, so "kirmizi" finds
    -- "Kırmızı". The store writes this table together with documents; there are no triggers.
    CREATE VIRTUAL TABLE documents_fts USING fts5(title, body, tags, tokenize='unicode61');

    -- One row per scalar attribute value (array elements and tags included): filters and facets.
    CREATE TABLE document_attrs (
      doc_rowid  INTEGER NOT NULL REFERENCES documents(rowid) ON DELETE CASCADE,
      index_name TEXT NOT NULL,
      key        TEXT NOT NULL,
      value      TEXT NOT NULL
    );
    CREATE INDEX document_attrs_lookup ON document_attrs (index_name, key, value, doc_rowid);
    CREATE INDEX document_attrs_doc ON document_attrs (doc_rowid);
    `,
    `
    -- Per-index language: 'tr' stems Turkish suffixes in the full-text rows and in queries.
    ALTER TABLE indexes ADD COLUMN language TEXT NOT NULL DEFAULT 'none' CHECK (language IN ('none', 'tr'));
    `,
    `
    -- Query-time vocabulary of an index: synonym groups (JSON string[][]), stop-words (JSON string[])
    -- and whether typo correction is on when a search does not say.
    ALTER TABLE indexes ADD COLUMN synonyms TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE indexes ADD COLUMN stopwords TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE indexes ADD COLUMN typo_tolerance INTEGER NOT NULL DEFAULT 0 CHECK (typo_tolerance IN (0, 1));

    -- Content mirror state: the release an index holds, when it was mirrored and when atc-content
    -- published it. Earlier versions kept the release number only in the description they wrote.
    ALTER TABLE indexes ADD COLUMN sync_release INTEGER;
    ALTER TABLE indexes ADD COLUMN synced_at INTEGER;
    ALTER TABLE indexes ADD COLUMN sync_published_at INTEGER;
    UPDATE indexes SET sync_release = CAST(substr(description, instr(description, ', release ') + 10) AS INTEGER), synced_at = updated_at
      WHERE description LIKE 'Published content of %, release % (atc-content)';

    -- Vocabulary of each index (analyzed terms, with the number of documents holding them) and the
    -- trigrams of every term, for typo correction. Written together with the documents.
    CREATE TABLE index_terms (
      index_name TEXT NOT NULL REFERENCES indexes(name) ON DELETE CASCADE,
      term       TEXT NOT NULL,
      docs       INTEGER NOT NULL,
      PRIMARY KEY (index_name, term)
    ) WITHOUT ROWID;
    CREATE TABLE index_trigrams (
      index_name TEXT NOT NULL,
      gram       TEXT NOT NULL,
      term       TEXT NOT NULL,
      PRIMARY KEY (index_name, gram, term),
      FOREIGN KEY (index_name, term) REFERENCES index_terms(index_name, term) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX index_trigrams_term ON index_trigrams (index_name, term);

    CREATE VIRTUAL TABLE temp.documents_vocab USING fts5vocab('main', 'documents_fts', 'instance');
    INSERT INTO index_terms (index_name, term, docs)
      SELECT d.index_name, v.term, COUNT(DISTINCT v.doc) FROM temp.documents_vocab v JOIN documents d ON d.rowid = v.doc
      WHERE length(v.term) <= 40 GROUP BY d.index_name, v.term;
    DROP TABLE temp.documents_vocab;
    WITH RECURSIVE g(index_name, term, p, i) AS (
      SELECT index_name, term, ' ' || term || ' ', 1 FROM index_terms
      UNION ALL SELECT index_name, term, p, i + 1 FROM g WHERE i + 3 <= length(p)
    )
    INSERT OR IGNORE INTO index_trigrams (index_name, gram, term) SELECT index_name, substr(p, i, 3), term FROM g WHERE i + 2 <= length(p);

    -- Numeric attribute values (array elements included) as REAL, for range filters.
    CREATE TABLE document_attrs_num (
      doc_rowid  INTEGER NOT NULL REFERENCES documents(rowid) ON DELETE CASCADE,
      index_name TEXT NOT NULL,
      key        TEXT NOT NULL,
      value      REAL NOT NULL
    );
    CREATE INDEX document_attrs_num_doc ON document_attrs_num (doc_rowid, key, value);
    INSERT INTO document_attrs_num (doc_rowid, index_name, key, value)
      SELECT d.rowid, d.index_name, j.key, j.value FROM documents d, json_each(d.attrs) j WHERE j.type IN ('integer', 'real');
    INSERT INTO document_attrs_num (doc_rowid, index_name, key, value)
      SELECT d.rowid, d.index_name, j.key, k.value FROM documents d, json_each(d.attrs) j, json_each(j.value) k WHERE j.type = 'array' AND k.type IN ('integer', 'real');

    -- Keyset browse: newest first over (updated_at, id).
    CREATE INDEX documents_index_keyset ON documents (index_name, updated_at DESC, id DESC);
    `,
  ];
}
