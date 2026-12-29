/** Types derived from route patterns and generated route names. @module */

type Segment<S extends string> = S extends `:${infer N}?`
  ? { readonly [K in N]?: string }
  : S extends `:${infer N}`
    ? { readonly [K in N]: string }
    : unknown;

type Segments<P extends string> = P extends `${infer Head}/${infer Tail}`
  ? Segment<Head> & Segments<Tail>
  : Segment<P>;

/** Whether the whole text is known; `false` or `boolean` when part of it is only known at run time. */
type IsLiteral<S extends string> = S extends string
  ? Record<never, never> extends Record<S, 1>
    ? false
    : true
  : never;

/** Merged through `infer`, so an error prints the parameters and not this type's name. */
type Flatten<T> = T extends infer Merged ? { readonly [K in keyof Merged]: Merged[K] } : never;

/** Applied to each pattern of a union alone; joined first, one without parameters erases the rest. */
type LiteralPathParams<P extends string> = P extends string ? Flatten<Segments<P>> : never;

/** Path parameters a handler reads for a literal pattern; any string for a computed one. @since 0.16.0 */
export type PathParams<P extends string> =
  IsLiteral<P> extends true ? LiteralPathParams<P> : Readonly<Record<string, string>>;

/** A group prefix followed by a path; `string` when either is computed. @since 0.16.0 */
export type JoinPath<Prefix extends string, Path extends string> = string extends Prefix | Path
  ? string
  : Prefix extends ''
    ? Path
    : `${Prefix}/${Path}`;

/** Parameters of a path registered under a group prefix. @since 0.16.0 */
export type RouteParams<Prefix extends string, Path extends string> = Prefix extends ''
  ? PathParams<Path>
  : PathParams<JoinPath<Prefix, Path>>;

/** The router accepts `*` as any whole segment, and at the end of the last one. */
type Wildcard<P extends string> = P extends `${string}*` | `${string}/*/${string}` | `*/${string}`
  ? { readonly '*': string }
  : unknown;

/** An object without keys accepts any object, so a pattern without parameters refuses every key. */
type NoneOr<T> = [keyof T] extends [never] ? Readonly<Record<string, never>> : T;

type LiteralUrlParams<P extends string> = P extends string
  ? NoneOr<Flatten<Segments<P> & Wildcard<P>>>
  : never;

/** Values `urlFor` needs for a pattern, including `'*'` for a wildcard. @since 0.16.0 */
export type UrlParams<P extends string> =
  IsLiteral<P> extends true ? LiteralUrlParams<P> : Readonly<Record<string, string>>;

/** Route names of this application, filled by `setu types`. @since 0.16.0 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- `setu types` fills it by declaration merging
export interface AppRoutes {}

/** Any string until `AppRoutes` is filled. @since 0.16.0 */
export type RouteName = [keyof AppRoutes] extends [never] ? string : keyof AppRoutes & string;

/** The name itself when it is a `RouteName` or partly computed; otherwise `RouteName`. @since 0.16.0 */
export type KnownRouteName<Name extends string> = Name extends RouteName
  ? Name
  : IsLiteral<Name> extends true
    ? RouteName
    : Name;

type PatternOf<N> = N extends keyof AppRoutes
  ? AppRoutes[N] extends string
    ? AppRoutes[N]
    : string
  : string;

type Query = Readonly<Record<string, string>>;

/** The arguments after the name: optional only when nothing is required. @since 0.16.0 */
export type UrlArguments<N> =
  Record<never, never> extends UrlParams<PatternOf<N>>
    ? [params?: UrlParams<PatternOf<N>>, query?: Query]
    : string extends PatternOf<N>
      ? [params?: Query, query?: Query]
      : [params: UrlParams<PatternOf<N>>, query?: Query];
