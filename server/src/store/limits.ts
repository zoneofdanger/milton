export const utf8Bytes = (value: string) =>
  new TextEncoder().encode(value).length;
