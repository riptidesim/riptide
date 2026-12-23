/**
 * Orders strings by UTF-16 code unit, the same on every machine. Use it, not
 * `localeCompare`, for anything sorted into an artifact or a digest: the
 * default locale comes from the environment, so `Åsa` and `Zoe` sort one way
 * under en_US and the other under sv_SE, and the same run would hash
 * differently on two machines.
 */
export function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
