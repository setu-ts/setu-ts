import { describe, expect, it } from 'vitest';
import { ResponseBuilder } from '../../src/context/response.ts';

function contentType(response: ResponseBuilder): string | null {
  return response.snapshot().headers.get('content-type');
}

describe('ResponseBuilder application-set content type', () => {
  it('keeps a content-type set before json()', () => {
    const response = new ResponseBuilder();
    response.header('content-type', 'application/hal+json').json({});
    expect(contentType(response)).toBe('application/hal+json');
  });

  it('keeps a content-type set before text(), in any letter case', () => {
    const response = new ResponseBuilder();
    response.header('Content-Type', 'text/csv').text('a');
    expect(contentType(response)).toBe('text/csv');
  });

  it('keeps a content-type set before html()', () => {
    const response = new ResponseBuilder();
    response.header('content-type', 'text/html').html('<p>hi</p>');
    expect(contentType(response)).toBe('text/html');
  });

  it('replaces the builder content type of an earlier json() with text()', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.text('a');
    expect(response.responseInitForSnapshot()?.headers).toEqual({
      'content-type': 'text/plain; charset=utf-8',
    });
    expect(contentType(response)).toBe('text/plain; charset=utf-8');
  });

  it('replaces the builder default of send(bytes) with json()', () => {
    const response = new ResponseBuilder();
    response.send(new Uint8Array([1]));
    response.json({});
    expect(contentType(response)).toBe('application/json; charset=utf-8');
  });

  it('replaces the builder default of send(bytes) with text()', () => {
    const response = new ResponseBuilder();
    response.send(new Uint8Array([1]));
    response.text('a');
    expect(contentType(response)).toBe('text/plain; charset=utf-8');
  });

  it('keeps a content-type written through a snapshot headers view', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.snapshot().headers.set('content-type', 'a/b');
    response.text('x');
    expect(contentType(response)).toBe('a/b');
  });

  it('keeps a content-type set to the builder value through header()', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.header('content-type', 'application/json; charset=utf-8');
    response.text('x');
    expect(contentType(response)).toBe('application/json; charset=utf-8');
  });

  it('keeps a content-type appended after json()', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.appendHeader('content-type', 'x/y');
    response.text('x');
    expect(contentType(response)).toBe('application/json; charset=utf-8, x/y');
  });

  it('keeps a content-type set through setHeaders() on a fresh builder', () => {
    const response = new ResponseBuilder();
    response.setHeaders({ 'Content-Type': 'text/csv' });
    response.text('a');
    expect(contentType(response)).toBe('text/csv');
  });

  it('keeps a frozen content-type set through setHeaders() on a fresh builder', () => {
    const response = new ResponseBuilder();
    response.setHeaders(Object.freeze({ 'content-type': 'text/csv' }));
    response.text('a');
    expect(contentType(response)).toBe('text/csv');
  });

  it('keeps a content-type set through setHeaders() after json()', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.setHeaders(Object.freeze({ 'content-type': 'application/json; charset=utf-8' }));
    response.text('x');
    expect(contentType(response)).toBe('application/json; charset=utf-8');
  });

  it('writes an unshaped JSON body over an application content type', () => {
    const response = new ResponseBuilder();
    response.header('content-type', 'text/csv');
    response.writeUnshapedJson({ error: 'Bad Request' }, 400);
    expect(contentType(response)).toBe('application/json; charset=utf-8');
  });

  it('writes an unshaped JSON body over a builder content type', () => {
    const response = new ResponseBuilder();
    response.text('a');
    response.writeUnshapedJson({ error: 'Bad Request' }, 400);
    expect(contentType(response)).toBe('application/json; charset=utf-8');
  });

  it('keeps plain json(), text() and html() on the fast path', () => {
    const json = new ResponseBuilder();
    json.json({});
    expect(json.responseInitForSnapshot()?.headers).toEqual({
      'content-type': 'application/json; charset=utf-8',
    });
    const text = new ResponseBuilder();
    text.text('a');
    expect(text.responseInitForSnapshot()?.headers).toEqual({
      'content-type': 'text/plain; charset=utf-8',
    });
    const html = new ResponseBuilder();
    html.html('<p>hi</p>');
    expect(html.responseInitForSnapshot()?.headers).toEqual({
      'content-type': 'text/html; charset=utf-8',
    });
  });

  it('drops the target of a redirect, and keeps a location the application wrote', () => {
    const fast = new ResponseBuilder();
    fast.redirect('/next');
    fast.dropBodyHeaders();
    expect(fast.snapshot().headers.get('location')).toBeNull();

    const materialized = new ResponseBuilder();
    materialized.header('x-request-id', '1').redirect('/next');
    materialized.dropBodyHeaders();
    expect([...materialized.snapshot().headers.keys()]).toEqual(['x-request-id']);

    const own = new ResponseBuilder();
    own.redirect('/orders/7');
    own.header('location', '/orders/7');
    own.dropBodyHeaders();
    expect(own.snapshot().headers.get('location')).toBe('/orders/7');
    own.redirect('/next');
    own.setHeaders({ location: '/orders/8' });
    own.dropBodyHeaders();
    expect(own.snapshot().headers.get('location')).toBe('/orders/8');
  });

  it('writes a terminal content type after dropBodyHeaders() removed the fast-path one', () => {
    const response = new ResponseBuilder();
    response.json({});
    response.dropBodyHeaders();
    expect(response.responseInitForSnapshot()).toBeUndefined();
    response.text('a');
    expect(contentType(response)).toBe('text/plain; charset=utf-8');
  });

  it('writes a terminal content type after dropBodyHeaders() removed a materialized one', () => {
    const response = new ResponseBuilder();
    response.header('x-kept', '1').json({});
    response.dropBodyHeaders();
    expect(response.snapshot().headers.has('content-type')).toBe(false);
    response.text('a');
    expect(contentType(response)).toBe('text/plain; charset=utf-8');
  });
});
