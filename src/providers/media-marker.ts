/**
 * llama-server with a vision projector (mmproj) splits the prompt on a per-process random string,
 * `<__media_<random>__>`, published in its `/props`. Any occurrence of the exact string in message
 * TEXT is taken as an image slot; with no image attached the request fails with 400 "Failed to
 * tokenize prompt" — and keeps failing on every later call, because the text stays in history.
 *
 * The only realistic way that string reaches a prompt is by reading the server itself (`curl
 * …/props`, a log), so neutralising it on the wire costs nothing: the random id means nothing to
 * the model. Done at send time rather than when the tool result is stored, so a session that
 * already holds the marker becomes usable again.
 */
const MEDIA_MARKER = /<__media_[A-Za-z0-9]+__>/g;

export function neutralizeMediaMarkers(text: string): string {
  return text.replace(MEDIA_MARKER, "[llama.cpp media marker]");
}
