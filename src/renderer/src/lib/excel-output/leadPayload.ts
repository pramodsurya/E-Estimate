import { buildLeadRenderData, leadMapCaptureFromProject } from '../typist-output/leadTypst'
import type { CompiledLeadDashboardEntry, EestimateProject } from '../../types/project'

/**
 * Build the native Lead Statement payload once for both the standalone Lead
 * export and the combined Project workbook. `key` is the stable variant id
 * used by the DATA sheets to reference the matching Lead summary rate cell.
 */
export function buildLeadExcelPayload(
  project: EestimateProject,
  entries: CompiledLeadDashboardEntry[]
) {
  const data = buildLeadRenderData(project, entries, leadMapCaptureFromProject(project))
  return {
    project: data.project,
    title: data.title,
    subtitle: data.subtitle,
    year: data.year,
    zone: data.zone,
    notes: data.notes,
    rows: data.rows.map((item, index) => ({
      key: entries[index]?.variantId || '',
      sl: item.sl,
      name: item.name,
      quarry: item.quarry,
      conveyanceClass: item.conveyance_class,
      leadKm: item.lead_km,
      liftM: item.lift_m,
      rate: item.rate,
      uses: item.uses,
      leadTypeTag: item.lead_type_tag ?? null
    })),
    materials: data.breakdowns.map((material) => ({
      sl: material.sl,
      name: material.name,
      leadKm: material.lead_km,
      leadTypeTag: material.lead_type_tag ?? null,
      route: material.route,
      rateUnit: material.rate_unit,
      liftM: material.lift_m ?? null,
      chargedLiftM: material.charged_lift_m ?? null,
      rate: material.rate,
      avgLead: material.avg_lead
        ? {
            modeLabel: material.avg_lead.mode_label,
            componentName: material.avg_lead.component_name,
            pointCount: material.avg_lead.point_count,
            avgKmText: material.avg_lead.avg_km_text,
            routes: material.avg_lead.routes.map((point) => ({
              index: point.index,
              chainageText: point.chainage_text,
              chainageM: point.chainage_m ?? null,
              routeKmText: point.route_km_text,
              routeKm: point.route_km ?? null
            }))
          }
        : null,
      weightedLead: material.weighted_lead
        ? {
            formula: material.weighted_lead.formula,
            entries: material.weighted_lead.entries.map((entry) => ({
              name: entry.name,
              leadKm: entry.lead_km,
              quantityText: entry.quantity_text,
              unit: entry.unit,
              product: entry.product
            })),
            totalQuantityText: material.weighted_lead.total_quantity_text,
            weightedAvgKmText: material.weighted_lead.weighted_avg_km_text
          }
        : null,
      steps: material.steps.map((step) => ({
        label: step.label,
        expression: step.expression,
        amount: step.amount,
        amountValue: step.amount_value
      })),
      calculation: material.calculation
        ? {
            leadRate: material.calculation.leadRate,
            loadingRate: material.calculation.loadingRate,
            unloadingRate: material.calculation.unloadingRate,
            liftRate: material.calculation.liftRate
          }
        : null
    })),
    signature: data.signature.map((sig) => ({
      designation: sig.designation,
      office: sig.office
    }))
  }
}
