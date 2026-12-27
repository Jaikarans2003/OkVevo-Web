import assert from 'node:assert/strict'

import { inputSchemaFromOpenApi } from './catalogEligibility'

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const doc = {
  paths: { '/bria/fibo-2/edit': { post: { requestBody: { content: { 'application/json': { schema: ref('Input') } } } } } },
  components: {
    schemas: {
      Input: { properties: { image_urls: ref('Links'), size: { anyOf: [ref('Size'), { type: 'string' }] } }, required: ['image_urls'], anyOf: [{ required: ['size'] }] },
      Links: { type: 'array', items: { type: 'string' } },
      Size: { type: 'object', properties: { inner: ref('Size') } },
    },
  },
}
const s = inputSchemaFromOpenApi(doc, 'bria/fibo-2/edit')!
assert.deepEqual(s.required, ['image_urls'], 'one of several alternatives is not required')
assert.deepEqual(s.fields, { image_urls: 'array', size: 'scalar' })
assert.ok(!JSON.stringify(s.json_schema).includes('$ref'), 'the schema stands on its own, a cycle ends')
assert.equal(inputSchemaFromOpenApi({ paths: {}, components: { schemas: {} } }, 'x'), null)

console.log('catalogEligibility.selfcheck: ok')
