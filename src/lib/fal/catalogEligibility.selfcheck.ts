import assert from 'node:assert/strict'

import { briaRoute, classifyOutput, requiredFieldsFromOpenApi } from './catalogEligibility'

assert.deepEqual(classifyOutput('bria/fibo/generate', 'text-to-image'), {
  action: 'price',
  type: 'image',
})
assert.deepEqual(classifyOutput('mureka/v9.5/generate/song', 'text-to-audio'), {
  action: 'hide',
  reason: 'unsupported_output_type',
  type: null,
})
assert.deepEqual(classifyOutput('mureka/api/generate/lyrics', 'text-to-text'), {
  action: 'hide',
  reason: 'utility_endpoint',
  type: null,
})
assert.deepEqual(classifyOutput('mureka/api/files/upload', 'unknown'), {
  action: 'hide',
  reason: 'utility_endpoint',
  type: null,
})
assert.deepEqual(classifyOutput('mureka/api/generate/lyrics-video', 'audio-to-video'), {
  action: 'hide',
  reason: 'utility_endpoint',
  type: 'video',
})

assert.deepEqual(briaRoute('bria/fibo-2/edit', 'image-to-image', ['image_urls']), {
  activate: true,
  type: 'image',
  modes: ['image_edit'],
})
assert.deepEqual(briaRoute('fal-ai/bria/background/remove', 'image-to-image', ['image_url']), {
  activate: true,
  type: 'image',
  modes: ['image_edit'],
})
assert.deepEqual(briaRoute('bria/video/background-removal', 'video-to-video', ['video_url']), {
  activate: true,
  type: 'video',
  modes: ['video_to_video'],
})
assert.deepEqual(briaRoute('bria/fibo-edit-1.5/expand', 'image-to-image', ['image_url']), {
  activate: true,
  type: 'image',
  modes: ['image_edit'],
})
assert.deepEqual(briaRoute('fal-ai/bria/expand', 'image-to-image', ['canvas_size', 'image_url']), {
  activate: false,
  reason: 'inputs_not_canonical',
})
assert.deepEqual(briaRoute('fal-ai/bria/eraser', 'image-to-image', ['image_url', 'mask_url']), {
  activate: false,
  reason: 'inputs_not_canonical',
})
assert.deepEqual(briaRoute('bria/video/erase/prompt', 'video-to-video', ['prompt', 'video_url']), {
  activate: true,
  type: 'video',
  modes: ['video_to_video'],
})
assert.deepEqual(briaRoute('bria/video/erase/mask', 'video-to-video', ['mask_video_url', 'video_url']), {
  activate: false,
  reason: 'inputs_not_canonical',
})
assert.deepEqual(briaRoute('bria/fibo-edit/edit', 'image-to-image', ['instruction', 'original_vgl', 'vgl']), {
  activate: false,
  reason: 'inputs_not_canonical',
})
assert.deepEqual(briaRoute('bria/upscale/image/exact', 'image-to-image', ['image_url']), {
  activate: true,
  type: 'image',
  modes: ['image_edit'],
})
assert.deepEqual(briaRoute('bria/video/increase-resolution', 'video-to-video', ['video_url']), {
  activate: true,
  type: 'video',
  modes: ['video_to_video'],
})
assert.equal(briaRoute('bria/video/background-removal/realtime', 'video-to-video', null)?.activate, false)
assert.equal(briaRoute('bria/fibo/generate', 'text-to-image', ['prompt']), null)
assert.equal(
  requiredFieldsFromOpenApi(
    {
      paths: {
        '/bria/fibo-2/edit': {
          post: {
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Input' } } },
            },
          },
        },
      },
      components: { schemas: { Input: { properties: { image_urls: {} }, required: ['image_urls'] } } },
    },
    'bria/fibo-2/edit'
  )?.join(','),
  'image_urls'
)
assert.equal(requiredFieldsFromOpenApi({ paths: {}, components: { schemas: {} } }, 'x'), null)

console.log('catalogEligibility.selfcheck: ok')
