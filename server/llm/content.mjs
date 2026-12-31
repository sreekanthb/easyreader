/**
 * Message content is a string, or parts: `{type: 'text', text}` and `{type: 'image', url}`, where
 * `url` is a base64 data URL. `writePart` turns a part into the form a wire expects.
 */
export const writeMessages = (messages, writePart) => messages.map(({ role, content }) => ({
  role, content: typeof content === 'string' ? content : content.map(writePart),
}));
