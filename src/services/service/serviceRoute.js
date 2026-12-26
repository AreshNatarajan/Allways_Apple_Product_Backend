// services/service/serviceRoute.js
//
// Own Branch Service - which workflow handles a Service ticket.
//
//   PENDING         just created, no workflow chosen yet (CUSTOMER_RECEIVED).
//   SERVICE_BRANCH  "Send to Service Branch": the central Service branch
//                   receives it, allocates the vendor and sends it back - the
//                   original workflow. Also set when the origin IS the central
//                   branch (that ticket skips shipping at creation).
//   OWN_BRANCH      "Send to Own Service": the origin branch keeps the device
//                   and runs the same vendor workflow itself. serviceBranchId
//                   is the origin branch, so every existing service-side step
//                   and check applies to it unchanged; the shipping steps are
//                   completed automatically (sameBranchCascade.js).
//
// A ticket saved before this field existed has no serviceRoute at all. It
// was created for the central branch, so it reads as SERVICE_BRANCH.
// That is also why Service.modal.js gives serviceRoute no schema default: a
// default would be filled in when such a document is loaded.
export const SERVICE_ROUTES = ["PENDING", "SERVICE_BRANCH", "OWN_BRANCH"];

export const effectiveServiceRoute = (service) => service?.serviceRoute || "SERVICE_BRANCH";

// Service list "Route" filter -> Mongo condition (null = no filter).
// SERVICE_BRANCH includes tickets with no serviceRoute (saved before routes).
export const serviceRouteFilter = (route) => {
  if (route === "PENDING") return { serviceRoute: "PENDING" };
  if (route === "OWN_BRANCH") return { serviceRoute: "OWN_BRANCH" };
  if (route === "SERVICE_BRANCH") return { serviceRoute: { $nin: ["PENDING", "OWN_BRANCH"] } };
  return null;
};
