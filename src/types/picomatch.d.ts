declare module "picomatch" {
  interface PicomatchOptions {
    dot?: boolean | undefined;
    nocase?: boolean | undefined;
    bash?: boolean | undefined;
  }
  type Matcher = (input: string) => boolean;
  function picomatch(glob: string | readonly string[], options?: PicomatchOptions): Matcher;
  export default picomatch;
}
