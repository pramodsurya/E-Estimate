import type { EestimateApi } from '../types/eestimateApi'

type NativeRateAnalysis = Pick<EestimateApi['rateAnalysis'], 'calculate' | 'calculateBase'>
let headlessEngine: NativeRateAnalysis | undefined

export class NativeRateAnalysisError extends Error {}

export function configureNativeRateAnalysis(engine: NativeRateAnalysis): void {
  headlessEngine = engine
}

export function nativeRateAnalysis(): NativeRateAnalysis {
  return headlessEngine ?? window.api.rateAnalysis
}
