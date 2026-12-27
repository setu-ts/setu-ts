/**
 * The compiler checks the field names a repository's query options name
 * against its entity type, and the data `create` takes against the
 * repository's `Create` type.
 *
 * Every assertion here is made by the type checker: an `@ts-expect-error`
 * fails the check when the line under it starts compiling again. The inner
 * functions are never invoked, so no database is reached.
 *
 * @module
 */
import { expectTypeOf, it } from 'vitest';
import type {
  CountOptions,
  FieldOf,
  FindOptions,
  IDatabaseService,
  IRepository,
  IUnitOfWork,
  Page,
  PageOptions,
  WhereOf,
} from '../../src/index.ts';

/** An entity declared as an interface. */
interface User {
  id: string;
  name: string;
  age: number;
  active: boolean;
  createdAt: Date;
}

/** An entity declared as a type, with an array, an object, an optional field and one that includes `undefined`. */
type Product = {
  id: number;
  title: string;
  tags: string[];
  meta: { color: string };
  note?: string;
  draft: string | undefined;
};

/** A `Create` type an application gives in place of `Partial<Product>`. */
type ProductDraft = { title: string };

it('refuses a misspelled field in where, orderBy and select for every read', () => {
  const check = (service: IDatabaseService): void => {
    const users = service.getRepository<User>('User');
    // findAll
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findAll({ where: { nme: 'Ada' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findAll({ orderBy: { nme: 'asc' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findAll({ select: ['nme'] });
    // findOne
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findOne({ where: { nme: 'Ada' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findOne({ orderBy: { nme: 'asc' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findOne({ select: ['nme'] });
    // findPage
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findPage({ where: { nme: 'Ada' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findPage({ orderBy: { nme: 'asc' } });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.findPage({ select: ['nme'] });
    // count
    // @ts-expect-error — `nme` is not a field of `User`.
    users.count({ where: { nme: 'Ada' } });
    // The compiler does not check the field names inside `filter`.
    users.findAll({ filter: { type: 'comparison', field: 'nme', operator: 'eq', value: 'Ada' } });
  };
  expectTypeOf(check).toBeFunction();
});

it('refuses a wrong value type in where and accepts null for every field', () => {
  const check = (service: IDatabaseService): void => {
    const users = service.getRepository<User>('User');
    // @ts-expect-error — `age` is a number.
    users.findAll({ where: { age: 'nine' } });
    // @ts-expect-error — `active` is a boolean.
    users.findAll({ where: { active: 'yes' } });
    // @ts-expect-error — `createdAt` is a `Date`.
    users.findAll({ where: { createdAt: 1700000000000 } });
    users.findAll({
      where: { id: null, name: null, age: null, active: null, createdAt: null },
    });
    // @ts-expect-error — `name` is text.
    users.count({ where: { age: null, name: 42 } });
    users.count({ where: { name: null, createdAt: new Date(0) } });
  };
  expectTypeOf(check).toBeFunction();
});

it('accepts any field name for an entity with no type, Record<string, unknown> or unknown', () => {
  const check = (service: IDatabaseService, uow: IUnitOfWork): void => {
    const untyped = service.getRepository('Anything');
    const record = service.getRepository<Record<string, unknown>>('Anything');
    const wide = service.getRepository<unknown>('Anything');
    untyped.findAll({ where: { nme: 'Ada' }, orderBy: { nme: 'asc' }, select: ['nme'] });
    record.findAll({ where: { nme: 'Ada' }, orderBy: { nme: 'asc' }, select: ['nme'] });
    wide.findAll({ where: { nme: 'Ada' }, orderBy: { nme: 'asc' }, select: ['nme'] });
    untyped.findOne({ where: { whatever: 1 }, orderBy: { other: 'desc' } });
    record.findOne({ where: { whatever: 1 }, orderBy: { other: 'desc' } });
    wide.findOne({ where: { whatever: 1 }, orderBy: { other: 'desc' } });
    untyped.findPage({ where: { whatever: 1 }, select: ['other'] });
    record.findPage({ where: { whatever: 1 }, select: ['other'] });
    wide.findPage({ where: { whatever: 1 }, select: ['other'] });
    untyped.count({ where: { whatever: 1 } });
    record.count({ where: { whatever: 1 } });
    wide.count({ where: { whatever: 1 } });
    expectTypeOf(untyped.findAll({ where: { any: 1 } })).toEqualTypeOf<Promise<unknown[]>>();
    expectTypeOf(record.findPage({ where: { any: 1 } })).toEqualTypeOf<
      Promise<Page<Record<string, unknown>>>
    >();
    expectTypeOf(wide.count()).toEqualTypeOf<Promise<number>>();
    uow.getRepository('Anything').findAll({ where: { nme: 'Ada' } });
    uow.getRepository<unknown>('Anything').count({ where: { nme: 'Ada' } });
  };
  expectTypeOf(check).toBeFunction();
});

it('reads an entity declared as an interface and one declared as a type', () => {
  const check = (service: IDatabaseService): void => {
    const users = service.getRepository<User>('User');
    users.findAll({
      where: { name: 'Ada', active: true, createdAt: new Date(0) },
      orderBy: { createdAt: 'desc' },
      select: ['id', 'name'],
    });
    expectTypeOf(users.findAll({ where: { active: true } })).toEqualTypeOf<Promise<User[]>>();
    expectTypeOf(users.findOne()).toEqualTypeOf<Promise<User | null>>();
    expectTypeOf(users.findPage({ orderBy: { id: 'asc' } })).toEqualTypeOf<Promise<Page<User>>>();
    expectTypeOf(users.count()).toEqualTypeOf<Promise<number>>();

    const products = service.getRepository<Product>('Product');
    // An array, an object and a field whose type includes `undefined` still
    // compile in `where`.
    products.findAll({
      where: { title: 'Bolt', tags: ['a'], meta: { color: 'red' }, note: 'x', draft: undefined },
      orderBy: { title: 'asc' },
      select: ['id', 'tags', 'meta', 'note', 'draft'],
    });
    // @ts-expect-error — `titel` is not a field of `Product`.
    products.findAll({ where: { titel: 'Bolt' } });
    // @ts-expect-error — an optional field does not take `undefined`.
    products.findAll({ where: { note: undefined } });
    expectTypeOf(products.findOne({ where: { title: 'Bolt' } })).toEqualTypeOf<
      Promise<Product | null>
    >();
  };
  expectTypeOf(check).toBeFunction();
});

it('compiles a generic function that reads through IRepository<E>', () => {
  const check = (service: IDatabaseService): void => {
    const list = <E>(repo: IRepository<E>): Promise<E[]> => repo.findAll();
    const first = <E>(repo: IRepository<E>): Promise<E | null> => repo.findOne();
    const page = <E>(repo: IRepository<E>): Promise<Page<E>> => repo.findPage({});
    const tally = <E>(repo: IRepository<E>): Promise<number> => repo.count();
    const products = service.getRepository<Product>('Product');
    expectTypeOf(list(products)).toEqualTypeOf<Promise<Product[]>>();
    expectTypeOf(first(products)).toEqualTypeOf<Promise<Product | null>>();
    expectTypeOf(page(products)).toEqualTypeOf<Promise<Page<Product>>>();
    expectTypeOf(tally(products)).toEqualTypeOf<Promise<number>>();
    const loose = <E>(repo: IRepository<E>, options: FindOptions<E>): Promise<E[]> =>
      repo.findAll(options);
    expectTypeOf(loose(products, { where: { title: 'Bolt' } })).toEqualTypeOf<Promise<Product[]>>();
  };
  expectTypeOf(check).toBeFunction();
});

it('takes Partial<Entity> as the data create accepts by default', () => {
  const check = (service: IDatabaseService, uow: IUnitOfWork): void => {
    const users = service.getRepository<User>('User');
    expectTypeOf(users.create).toEqualTypeOf<(data: Partial<User>) => Promise<User>>();
    users.create({});
    users.create({ name: 'Ada' });
    // @ts-expect-error — `nme` is not a field of `User`.
    users.create({ nme: 'Ada' });
    // @ts-expect-error — `age` is a number.
    users.create({ age: 'nine' });
    uow.getRepository<User>('User').create({ name: 'Ada' });
  };
  expectTypeOf(check).toBeFunction();
});

it('requires the Create type a repository is given', () => {
  const check = (service: IDatabaseService): void => {
    const drafted = service.getRepository<Product, number, ProductDraft>('Product');
    expectTypeOf(drafted.create).toEqualTypeOf<(data: ProductDraft) => Promise<Product>>();
    drafted.create({ title: 'Bolt' });
    // @ts-expect-error — `title` is required.
    drafted.create({});
    // @ts-expect-error — `price` is not a member of `ProductDraft`.
    drafted.create({ title: 'Bolt', price: 1 });
    expectTypeOf(drafted).toEqualTypeOf<IRepository<Product, number, ProductDraft>>();
    // `update` still takes `Partial<Entity>`.
    expectTypeOf(drafted.update).toEqualTypeOf<
      (id: number, data: Partial<Product>) => Promise<Product>
    >();
    drafted.update(7, {});
  };
  expectTypeOf(check).toBeFunction();
});

it('gives a repository from the unit of work and one from the service the same types', () => {
  const check = (service: IDatabaseService, uow: IUnitOfWork): void => {
    const outer = service.getRepository<User>('User');
    const inner = uow.getRepository<User>('User');
    expectTypeOf(inner).toEqualTypeOf<IRepository<User, string, Partial<User>>>();
    expectTypeOf(outer).toEqualTypeOf<typeof inner>();
    const outerDraft = service.getRepository<Product, number, ProductDraft>('Product');
    const innerDraft = uow.getRepository<Product, number, ProductDraft>('Product');
    expectTypeOf(innerDraft).toEqualTypeOf<typeof outerDraft>();
    outerDraft.create({ title: 'Bolt' });
    innerDraft.create({ title: 'Bolt' });
    const reads = (repository: IRepository<User>): Promise<User | null> =>
      repository.findOne({ where: { name: 'Ada' } });
    reads(outer);
    reads(inner);
  };
  expectTypeOf(check).toBeFunction();
});

it('names the field types of an entity in WhereOf and FieldOf', () => {
  const check = (): void => {
    expectTypeOf<WhereOf<User>>().toEqualTypeOf<{
      readonly id?: string | null;
      readonly name?: string | null;
      readonly age?: number | null;
      readonly active?: boolean | null;
      readonly createdAt?: Date | null;
    }>();
    expectTypeOf<FieldOf<User>>().toEqualTypeOf<'id' | 'name' | 'age' | 'active' | 'createdAt'>();
    expectTypeOf<WhereOf<Product>>().toEqualTypeOf<{
      readonly id?: number | null;
      readonly title?: string | null;
      readonly tags?: string[] | null;
      readonly meta?: { color: string } | null;
      readonly note?: string | null;
      readonly draft?: string | undefined | null;
    }>();
    expectTypeOf<FieldOf<Product>>().toEqualTypeOf<
      'id' | 'title' | 'tags' | 'meta' | 'note' | 'draft'
    >();
    expectTypeOf<WhereOf<Record<string, unknown>>>().toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf<WhereOf<unknown>>().toEqualTypeOf<Record<string, unknown>>();
    expectTypeOf<FieldOf<Record<string, unknown>>>().toEqualTypeOf<string>();
    expectTypeOf<FieldOf<unknown>>().toEqualTypeOf<string>();
    expectTypeOf<FindOptions['where']>().toEqualTypeOf<Record<string, unknown> | undefined>();
    expectTypeOf<FindOptions<User>['select']>().toEqualTypeOf<
      readonly ('id' | 'name' | 'age' | 'active' | 'createdAt')[] | undefined
    >();
    expectTypeOf<PageOptions<User>>().toEqualTypeOf<FindOptions<User>>();
    expectTypeOf<CountOptions<Product>['where']>().toEqualTypeOf<WhereOf<Product> | undefined>();
  };
  expectTypeOf(check).toBeFunction();
});
