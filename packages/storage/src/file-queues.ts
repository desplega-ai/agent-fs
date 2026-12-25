/** The types that can get an image vector. A provider that supports another type needs it here. */
const IMAGE_VECTOR_TYPES = "(content_type LIKE 'image/%' OR content_type = 'application/pdf')";

/**
 * The files that wait for embedding, and the ones that were never queued. The server asks for them
 * before it opens its port, so a partial index holds each set. SQLite uses one only when the query
 * repeats these terms: pass them with `sql.raw`, not as parameters.
 */
export const FILE_QUEUES = {
  textPending: "embedding_status = 'pending' AND is_deleted = 0",
  pdfUnqueued: "embedding_status IS NULL AND is_deleted = 0 AND content_type = 'application/pdf'",
  imagePending: "image_embedding_status = 'pending' AND is_deleted = 0",
  imageUnqueued: `image_embedding_status IS NULL AND is_deleted = 0 AND ${IMAGE_VECTOR_TYPES}`,
};
