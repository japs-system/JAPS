function routeLabel(route) {
  if (!route) return "";
  if (route.route_type === "special") {
    return `Special Trip — ${route.special_type || "Unspecified"}`;
  }
  return `${route.origin} → ${route.destination}`;
}

module.exports = { routeLabel };
