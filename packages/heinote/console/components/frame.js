PDL_COMPONENTS['plugin:local.heinote/frame'] = function (props, scope, root) {
  const frame = pvDeep(props, root, scope);
  // HeiNote redeems a ticket once. Keep this frame out of the Host's
  // live-island cloning path, which can navigate a duplicate during redraw.
  return '<iframe class="vw-widget tall" data-frame-key="heinote.desk" src="' + h(frame.src) +
    '" title="' + h(frame.title) +
    '" referrerpolicy="origin" sandbox="allow-scripts allow-forms allow-same-origin"></iframe>';
};
