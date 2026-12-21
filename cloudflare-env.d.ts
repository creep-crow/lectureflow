declare namespace Cloudflare {
  interface Env {
    DB?: D1Database;
    BUCKET?: R2Bucket;
    TRANSLATION_ALLOWED_HOSTS?: string;
  }
}
