/** Synthesizes a valid deterministic 16kHz 16-bit mono PCM WAV payload as base64. */
export function synthesizeLectureWavBase64(durationMs = 1500, freqHz = 440) {
  const sampleRate = 16000;
  const numSamples = Math.max(160, Math.round((sampleRate * durationMs) / 1000));
  const dataBytes = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 6000,
    );
    buffer.writeInt16LE(sample, 44 + i * 2);
  }
  return buffer.toString("base64");
}

export const AUDIO_FIXTURES = [
  {
    id: "audio-ml-supervised",
    topic: "Machine Learning: Supervised Learning & Training Sets",
    durationMs: 2400,
    wavBase64: synthesizeLectureWavBase64(2400, 440),
    referenceTranscript:
      "In supervised learning, the model learns a mapping from labeled examples in the training set to minimize empirical risk.",
    requiredTerms: ["supervised learning", "training set", "empirical risk"],
    mockGeminiRestResponse: {
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [
              {
                text: "In supervised learning, the model learns a mapping from labeled examples in the training set to minimize empirical risk.",
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 118,
        candidatesTokenCount: 24,
        totalTokenCount: 142,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 42 },
          { modality: "AUDIO", tokenCount: 76 },
        ],
      },
    },
    mockGeminiLiveFrames: [
      {
        serverContent: {
          inputTranscription: {
            text: "In supervised learning, the model learns a mapping from labeled examples",
          },
        },
        usageMetadata: {
          promptTokenCount: 64,
          responseTokenCount: 14,
          totalTokenCount: 78,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 48 }],
        },
      },
      {
        serverContent: {
          inputTranscription: {
            text: "in the training set to minimize empirical risk.",
          },
        },
        usageMetadata: {
          promptTokenCount: 52,
          responseTokenCount: 11,
          totalTokenCount: 63,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 36 }],
        },
      },
    ],
  },
  {
    id: "audio-linalg-eigenvalues",
    topic: "Linear Algebra: Eigenvalues & Symmetric Matrices",
    durationMs: 2000,
    wavBase64: synthesizeLectureWavBase64(2000, 523),
    referenceTranscript:
      "Every real symmetric matrix has real eigenvalues and an orthonormal basis of eigenvectors.",
    requiredTerms: ["symmetric matrix", "eigenvalues", "orthonormal"],
    mockGeminiRestResponse: {
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [
              {
                text: "Every real symmetric matrix has real eigenvalues and an orthonormal basis of eigenvectors.",
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 104,
        candidatesTokenCount: 19,
        totalTokenCount: 123,
        promptTokensDetails: [
          { modality: "TEXT", tokenCount: 42 },
          { modality: "AUDIO", tokenCount: 62 },
        ],
      },
    },
    mockGeminiLiveFrames: [
      {
        serverContent: {
          inputTranscription: {
            text: "Every real symmetric matrix has real eigenvalues and an orthonormal basis of eigenvectors.",
          },
        },
        usageMetadata: {
          promptTokenCount: 82,
          responseTokenCount: 18,
          totalTokenCount: 100,
          promptTokensDetails: [{ modality: "AUDIO", tokenCount: 62 }],
        },
      },
    ],
  },
];

export const TRANSLATION_FIXTURES = [
  {
    id: "real-analysis-inclusions",
    topic: "Real Analysis: Number Systems & Polynomial Equations",
    context:
      "A real analysis lecture about number systems and polynomial equations.",
    fragments: [
      {
        id: "11111111-1111-4111-8111-111111111101",
        text: "Now that we have the inclusions, natural numbers are contained in the integers, which are contained in the rational numbers, and if",
      },
      {
        id: "11111111-1111-4111-8111-111111111102",
        text: "you look at why these systems were invented, they were introduced to solve, you know",
      },
      {
        id: "11111111-1111-4111-8111-111111111103",
        text: "polynomial equations that you couldn't solve in the previous number system.",
      },
    ],
    referenceDrafts: [
      "既然我们已经有了这些包含关系：自然数包含于整数，整数包含于有理数，而且如果",
      "你回顾这些数系最初为何被提出，它们是为了求解，你知道",
      "在之前的数系中无法求解的多项式方程。",
    ],
    referenceGroups: [
      {
        ids: [
          "11111111-1111-4111-8111-111111111101",
          "11111111-1111-4111-8111-111111111102",
          "11111111-1111-4111-8111-111111111103",
        ],
        translation:
          "既然我们已经建立了这些包含关系——自然数包含于整数，整数包含于有理数——如果你回顾这些数系为何被提出，就会发现它们是为了求解在原有数系中无解的多项式方程。",
      },
    ],
    requiredTerms: ["自然数", "整数", "有理数", "多项式方程"],
    streamDraft: true,
    mockDraftResponses: [
      {
        streamEvents: [
          {
            choices: [
              {
                index: 0,
                delta: {
                  content:
                    "既然我们已经有了这些包含关系：自然数包含于整数，整数包含于有理数，",
                },
              },
            ],
          },
          {
            choices: [
              { index: 0, delta: { content: "而且如果" }, finish_reason: "stop" },
            ],
          },
          {
            choices: [],
            usage: {
              prompt_tokens: 152,
              completion_tokens: 34,
              total_tokens: 186,
            },
          },
        ],
      },
      {
        streamEvents: [
          {
            choices: [
              {
                index: 0,
                delta: {
                  content: "你回顾这些数系为何被提出，它们是为了求解，你知道",
                },
                finish_reason: "stop",
              },
            ],
          },
          {
            choices: [],
            usage: {
              prompt_tokens: 146,
              completion_tokens: 26,
              total_tokens: 172,
            },
          },
        ],
      },
      {
        streamEvents: [
          {
            choices: [
              {
                index: 0,
                delta: { content: "在之前的数系中无法求解的多项式方程。" },
                finish_reason: "stop",
              },
            ],
          },
          {
            choices: [],
            usage: {
              prompt_tokens: 140,
              completion_tokens: 18,
              total_tokens: 158,
            },
          },
        ],
      },
    ],
    mockRefineResponse: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              groups: [
                {
                  ids: [
                    "11111111-1111-4111-8111-111111111101",
                    "11111111-1111-4111-8111-111111111102",
                    "11111111-1111-4111-8111-111111111103",
                  ],
                  translation:
                    "既然我们已经建立了这些包含关系——自然数包含于整数，整数包含于有理数——如果你回顾这些数系为何被提出，就会发现它们是为了求解在原有数系中无法求解的多项式方程。",
                },
              ],
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 368,
        completion_tokens: 112,
        total_tokens: 480,
        completion_tokens_details: {
          reasoning_tokens: 44,
        },
      },
    },
  },
  {
    id: "ml-regularization",
    topic: "Machine Learning: L2 Regularization & Validation Accuracy",
    context:
      "A machine learning lecture on overfitting, L2 regularization, and hyperparameters.",
    fragments: [
      {
        id: "22222222-2222-4222-8222-222222222201",
        text: "When we add L2 regularization with lambda equal to 0.01, validation accuracy improves to 95.4%.",
      },
    ],
    referenceDrafts: [
      "当我们加入 λ 等于 0.01 的 L2 正则化后，验证集准确率提升到了 95.4%。",
    ],
    referenceGroups: [
      {
        ids: ["22222222-2222-4222-8222-222222222201"],
        translation:
          "当我们加入 λ=0.01 的 L2 正则化后，验证集准确率提升至 95.4%。",
      },
    ],
    requiredTerms: ["L2", "0.01", "95.4%"],
    streamDraft: false,
    mockDraftResponses: [
      {
        json: {
          choices: [
            {
              message: {
                content:
                  "当我们加入 lambda 等于 0.01 的 L2 正则化后，验证集准确率提升到了 95.4%。",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 138,
            completion_tokens: 28,
            total_tokens: 166,
          },
        },
      },
    ],
    mockRefineResponse: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              groups: [
                {
                  ids: ["22222222-2222-4222-8222-222222222201"],
                  translation:
                    "当我们加入 λ 等于 0.01 的 L2 正则化后，验证集准确率提升至 95.4%。",
                },
              ],
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 262,
        completion_tokens: 68,
        total_tokens: 330,
        completion_tokens_details: {
          reasoning_tokens: 24,
        },
      },
    },
  },
  {
    id: "systems-consensus",
    topic: "Distributed Systems: Raft Consensus & Complexity",
    context:
      "A distributed systems lecture covering Raft leader election and tail latency.",
    fragments: [
      {
        id: "33333333-3333-4333-8333-333333333301",
        text: "In Raft consensus, keeping the log compaction cost at O(n log n) helps maintain 99.9% availability.",
      },
    ],
    referenceDrafts: [
      "在 Raft 共识算法中，将日志压缩开销保持在 O(n log n) 有助于维持 99.9% 的可用性。",
    ],
    referenceGroups: [
      {
        ids: ["33333333-3333-4333-8333-333333333301"],
        translation:
          "在 Raft 共识协议中，将日志压缩开销控制在 O(n log n) 级别有助于维持 99.9% 的可用性。",
      },
    ],
    requiredTerms: ["Raft", "O(n log n)", "99.9%"],
    streamDraft: false,
    mockDraftResponses: [
      {
        json: {
          choices: [
            {
              message: {
                content:
                  "在 Raft 共识算法中，将日志压缩开销保持在 O(n log n) 有助于维持 99.9% 的可用性。",
              },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 141,
            completion_tokens: 31,
            total_tokens: 172,
          },
        },
      },
    ],
    mockRefineResponse: {
      choices: [
        {
          message: {
            content: JSON.stringify({
              groups: [
                {
                  ids: ["33333333-3333-4333-8333-333333333301"],
                  translation:
                    "在 Raft 共识协议中，将日志压缩开销控制在 O(n log n) 级别有助于维持 99.9% 的可用性。",
                },
              ],
            }),
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 274,
        completion_tokens: 72,
        total_tokens: 346,
        completion_tokens_details: {
          reasoning_tokens: 28,
        },
      },
    },
  },
];
