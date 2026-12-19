-- M2c final review: record the embedding model a document's chunks were built with, so a model change (U-02) is
-- detected and the document re-indexed at boot instead of silently disappearing from search.
ALTER TABLE memory_documents ADD COLUMN indexed_model text;
