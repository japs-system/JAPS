export interface RouteSummary {
  id: number;
  route_type?: 'regular' | 'special';
  special_type?: string | null;
  origin: string | null;
  destination: string | null;
  distance_km?: number | null;
}

export function routeDisplayName(
  route: Pick<RouteSummary, 'route_type' | 'special_type' | 'origin' | 'destination'> | null | undefined,
): string {
  if (!route) return '—';
  if (route.route_type === 'special') {
    return `Special Trip — ${route.special_type || 'Unspecified'}`;
  }
  return `${route.origin ?? '—'} → ${route.destination ?? '—'}`;
}
