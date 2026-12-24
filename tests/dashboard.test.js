import { describe, test, expect } from '@jest/globals';
import { renderDashboard } from '../dashboard.js';

const html = renderDashboard();

describe('dashboard page', () => {
    test('inline script survives the template literal and parses', () => {
        const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
        expect(script).toContain('castVote');
        expect(() => new Function(script)).not.toThrow();
    });

    test('every form control has a label', () => {
        const ids = [...html.matchAll(/<(?:input|select)\b[^>]*\bid="([^"]+)"/g)].map(m => m[1]);
        expect(ids).toEqual(['f-text', 'f-type', 'f-vote', 'f-model']);
        ids.forEach(id => expect(html).toContain(`<label for="${id}">`));
    });

    test('section links and script lookups point at elements that exist', () => {
        const ids = [
            ...[...html.matchAll(/href="#([^"]+)"/g)].map(m => m[1]),
            ...[...html.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1])
        ];
        expect(ids).toContain('posts');
        ids.forEach(id => expect(html).toContain(`id="${id}"`));
    });

    test('deleting everything goes through a confirmation dialog', () => {
        expect(html).toContain('<dialog id="confirm"');
        expect(html).toContain('returnValue !== \'delete\'');
    });
});
