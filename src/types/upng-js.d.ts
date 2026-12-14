declare module 'upng-js' {
  interface DecodedImage {
    width: number;
    height: number;
    depth: number;
    ctype: number;
    frames: Array<{ rect: unknown; delay: number; dispose: number; blend: number }>;
    tabs: Record<string, unknown>;
    data: Uint8Array;
  }

  const UPNG: {
    encode(imgs: ArrayBuffer[], w: number, h: number, cnum: number, dels?: number[]): ArrayBuffer;
    decode(buff: ArrayBuffer): DecodedImage;
    toRGBA8(out: DecodedImage): ArrayBuffer[];
  };

  export default UPNG;
}
