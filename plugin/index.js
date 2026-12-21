/** Host half of the frozen-lake bundle; the Client module owns rendering. */
export const name = '@local/ai-studio-lake-decoration'

const PLAY_WITH_CONTENT_DESCRIPTION =
  'Play the frozen-lake animation even when the composer already contains text; it resumes after every pause.'

/**
 * Standard-schema config descriptor so the plugin settings form can expose the
 * option without depending on a schema package at runtime.
 */
function descriptor(field) {
  return {
    type: field.type,
    meta: { ...field.meta },
    ...(field.dict
      ? { dict: Object.fromEntries(Object.entries(field.dict).map(([key, value]) => [key, descriptor(value)])) }
      : {}),
    toJSON() {
      return JSON.parse(JSON.stringify({ ...this, toJSON: undefined }))
    },
  }
}

function normalize(value) {
  const source = value === undefined || value === null ? {} : value
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('config must be an object')
  }
  return { playWithContent: source.playWithContent === true }
}

export const Config = Object.assign(
  descriptor({ type: 'object', meta: {}, dict: {
    playWithContent: { type: 'boolean', meta: { volatile: true, description: PLAY_WITH_CONTENT_DESCRIPTION } },
  } }),
  {
    '~standard': {
      version: 1,
      vendor: 'ai-studio-lake-decoration',
      validate(value) {
        try {
          return { value: normalize(value) }
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
  },
)

export function apply() {}
